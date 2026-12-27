'use strict';

const Database = require('better-sqlite3');
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  openDatabase,
  insertMetric,
  insertMetrics,
  getLatestMetrics,
  getMetricHistory,
  getMetricHistoryWithRollup,
  insertEvent,
  getRecentEvents,
  searchEvents,
  getActiveAlerts,
  createAlert,
  resolveAlert,
  acknowledgeAlert,
  insertServiceVersion,
  getLatestServiceVersions,
  getLastCollectionTime,
  saveProcessSnapshot,
  getProcessSnapshot,
  isValidMetricHost,
  upsertServiceSnapshot,
  getServiceSnapshots,
  getServiceSnapshot,
  pruneServiceSnapshots,
  getLatestTimerRun,
} = require('../src/db');
const { handlePush } = require('../src/fleet/ingest');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
  const dbPath = path.join(dir, 'test.db');
  return openDatabase(dbPath);
}

describe('openDatabase', () => {
  it('creates database with all tables', () => {
    const db = tmpDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const names = tables.map(t => t.name);
    assert.ok(names.includes('metrics'));
    assert.ok(names.includes('metrics_rollup'));
    assert.ok(names.includes('events'));
    assert.ok(names.includes('alerts'));
    assert.ok(names.includes('service_versions'));
    assert.ok(names.includes('process_snapshots'));
    assert.ok(names.includes('fleet_hosts'));
    assert.ok(names.includes('fleet_metrics'));
    assert.ok(names.includes('service_snapshots'));
    assert.ok(names.includes('systemd_supervision_audits'));
    assert.ok(names.includes('synthetic_journeys'));
    assert.ok(names.includes('code_health_objective_snapshots'));
    assert.ok(names.includes('code_health_objective_gaps'));
    assert.ok(names.includes('code_health_subjective_records'));
    assert.ok(names.includes('code_health_subjective_sources'));
    assert.ok(names.includes('code_health_audit'));
    assert.ok(names.includes('code_health_objective_runs'));
    assert.ok(db.prepare('PRAGMA table_info(code_health_audit)').all().some((column) => column.name === 'source_id'));
    const serviceVersionCols = db.prepare('PRAGMA table_info(service_versions)').all();
    assert.ok(serviceVersionCols.some((c) => c.name === 'health_status'));
    assert.ok(serviceVersionCols.some((c) => c.name === 'health_reason'));
    const fleetHostCols = db.prepare('PRAGMA table_info(fleet_hosts)').all();
    assert.ok(fleetHostCols.some((c) => c.name === 'membership_state'));
    assert.ok(fleetHostCols.some((c) => c.name === 'alias_of'));
    assert.ok(fleetHostCols.some((c) => c.name === 'retired_at'));
    db.close();
  });

  it('runs migrations idempotently', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
    const dbPath = path.join(dir, 'test.db');
    const db1 = openDatabase(dbPath);
    db1.close();
    // Open again — should not throw
    const db2 = openDatabase(dbPath);
    const version = db2.pragma('user_version', { simple: true });
    assert.strictEqual(version, 17); // bump when MIGRATIONS grows (v17 critical-alert reminder re-stamp)
    db2.close();
  });

  it('migrates v15 code-health audit rows forward and admits the current status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
    const dbPath = path.join(dir, 'test.db');
    openDatabase(dbPath).close();
    const legacy = new Database(dbPath);
    legacy.exec(`
      DROP TABLE code_health_objective_runs;
      DROP TABLE code_health_audit;
      CREATE TABLE code_health_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_at TEXT NOT NULL,
        source_id TEXT,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('objective', 'subjective', 'retention')),
        operation TEXT NOT NULL CHECK (operation IN ('admit', 'reconcile', 'expire')),
        status TEXT NOT NULL CHECK (status IN ('committed', 'rejected', 'unavailable', 'disabled', 'unconfigured', 'incomplete', 'no-artifacts')),
        repo_owner TEXT,
        repo_name TEXT,
        record_count INTEGER NOT NULL DEFAULT 0 CHECK (record_count >= 0)
      );
    `);
    legacy.prepare(`INSERT INTO code_health_audit (id, event_at, source_id, source_kind, operation, status, record_count)
      VALUES (41, '2026-10-01T00:00:00Z', 'objective:o/r', 'objective', 'admit', 'incomplete', 0)`).run();
    assert.throws(() => legacy.prepare(`INSERT INTO code_health_audit (event_at, source_kind, operation, status)
      VALUES ('2026-10-01T00:00:00Z', 'objective', 'admit', 'current')`).run(), /CHECK/);
    legacy.pragma('user_version = 15');
    legacy.close();

    const db = openDatabase(dbPath);
    assert.equal(db.pragma('user_version', { simple: true }), 17);
    assert.deepEqual(db.prepare('SELECT id, status FROM code_health_audit').all(), [{ id: 41, status: 'incomplete' }]);
    const inserted = db.prepare(`INSERT INTO code_health_audit (event_at, source_kind, operation, status)
      VALUES ('2026-10-02T00:00:00Z', 'objective', 'admit', 'current')`).run();
    assert.equal(inserted.lastInsertRowid, 42);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' AND tbl_name IN ('code_health_audit', 'code_health_objective_runs')").all().map((row) => row.name).sort();
    assert.deepEqual(indexes, [
      'idx_code_health_audit_source', 'idx_code_health_audit_time',
      'idx_code_health_objective_runs_expiry', 'idx_code_health_objective_runs_outcome',
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM code_health_objective_runs').get().n, 0);
    db.close();
  });

  it('keeps the audit id high-water mark across the v16 rebuild so ids are never reused', () => {
    const legacyAudit = `CREATE TABLE code_health_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_at TEXT NOT NULL,
      source_id TEXT,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('objective', 'subjective', 'retention')),
      operation TEXT NOT NULL CHECK (operation IN ('admit', 'reconcile', 'expire')),
      status TEXT NOT NULL CHECK (status IN ('committed', 'rejected', 'unavailable', 'disabled', 'unconfigured', 'incomplete', 'no-artifacts')),
      repo_owner TEXT,
      repo_name TEXT,
      record_count INTEGER NOT NULL DEFAULT 0 CHECK (record_count >= 0)
    );`;
    const insert = `INSERT INTO code_health_audit (id, event_at, source_kind, operation, status)
      VALUES (?, '2026-10-01T00:00:00Z', 'objective', 'admit', 'incomplete')`;
    const next = `INSERT INTO code_health_audit (event_at, source_kind, operation, status)
      VALUES ('2026-10-02T00:00:00Z', 'objective', 'admit', 'current')`;
    // Remaining ids after the highest rows were deleted: some rows left, and none.
    for (const remaining of [[7], []]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
      const dbPath = path.join(dir, 'test.db');
      openDatabase(dbPath).close();
      const legacy = new Database(dbPath);
      legacy.exec(`DROP TABLE code_health_objective_runs; DROP TABLE code_health_audit; ${legacyAudit}`);
      for (const id of [7, 41]) legacy.prepare(insert).run(id);
      legacy.prepare('DELETE FROM code_health_audit WHERE id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(remaining));
      legacy.pragma('user_version = 15');
      legacy.close();

      const db = openDatabase(dbPath);
      assert.deepEqual(db.prepare('SELECT id FROM code_health_audit ORDER BY id').all().map((row) => row.id), remaining);
      assert.equal(db.prepare(next).run().lastInsertRowid, 42, `remaining ids ${JSON.stringify(remaining)}`);
      db.close();
    }
  });

  it('migrates legacy fleet tables without inventing an agent version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
    const dbPath = path.join(dir, 'test.db');

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE fleet_hosts (
        hostname TEXT PRIMARY KEY,
        label TEXT,
        role TEXT,
        os TEXT,
        platform TEXT,
        ip TEXT,
        always_on INTEGER NOT NULL DEFAULT 1,
        first_seen TEXT,
        last_seen TEXT
      );

      CREATE TABLE fleet_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        hostname TEXT NOT NULL,
        cpu_pct REAL,
        ram_total_mb REAL,
        ram_used_mb REAL,
        ram_used_pct REAL,
        uptime_s INTEGER,
        load_1 REAL,
        load_5 REAL,
        load_15 REAL,
        temp_cpu_c REAL,
        temp_gpu_c REAL,
        disk TEXT,
        extra TEXT,
        received_at TEXT NOT NULL
      );
    `);
    legacy.prepare(`
      INSERT INTO fleet_hosts (hostname, label, os, platform, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('legacy-node', 'Legacy node', 'linux', 'pi5', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
    legacy.prepare(`
      INSERT INTO fleet_metrics (timestamp, hostname, cpu_pct, received_at)
      VALUES (?, ?, ?, ?)
    `).run('2026-06-01T00:00:00Z', 'legacy-node', 12, '2026-06-01T00:00:00Z');
    legacy.pragma('user_version = 9');
    legacy.close();

    const db = openDatabase(dbPath);
    assert.equal(db.pragma('user_version', { simple: true }), 17);

    const hostCols = db.prepare('PRAGMA table_info(fleet_hosts)').all();
    const metricCols = db.prepare('PRAGMA table_info(fleet_metrics)').all();
    assert.ok(hostCols.some((c) => c.name === 'agent_version'));
    assert.ok(hostCols.some((c) => c.name === 'membership_state'));
    assert.ok(hostCols.some((c) => c.name === 'alias_of'));
    assert.ok(hostCols.some((c) => c.name === 'retired_at'));
    assert.ok(metricCols.some((c) => c.name === 'agent_version'));

    const host = db.prepare('SELECT hostname, agent_version FROM fleet_hosts WHERE hostname = ?').get('legacy-node');
    const metric = db.prepare('SELECT hostname, agent_version FROM fleet_metrics WHERE hostname = ?').get('legacy-node');
    assert.equal(host.agent_version, null);
    assert.equal(metric.agent_version, null);
    db.close();
  });

  it('upgrades a v11 health schema through the current migrations', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
    const dbPath = path.join(dir, 'test.db');

    const v11 = new Database(dbPath);
    v11.exec(`
      CREATE TABLE service_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        checked_at TEXT NOT NULL,
        service TEXT NOT NULL,
        host TEXT NOT NULL,
        deployed_commit TEXT,
        latest_commit TEXT,
        commits_behind INTEGER,
        health_status TEXT,
        health_reason TEXT
      );
      CREATE TABLE fleet_hosts (
        hostname TEXT PRIMARY KEY,
        always_on INTEGER NOT NULL DEFAULT 1,
        agent_version TEXT
      );
    `);
    v11.pragma('user_version = 11');
    v11.close();

    const db = openDatabase(dbPath);
    assert.equal(db.pragma('user_version', { simple: true }), 17);
    const hostCols = db.prepare('PRAGMA table_info(fleet_hosts)').all();
    assert.ok(hostCols.some((c) => c.name === 'agent_version'));
    assert.ok(hostCols.some((c) => c.name === 'membership_state'));
    assert.ok(hostCols.some((c) => c.name === 'alias_of'));
    assert.ok(hostCols.some((c) => c.name === 'retired_at'));
    const serviceVersionCols = db.prepare('PRAGMA table_info(service_versions)').all();
    assert.ok(serviceVersionCols.some((c) => c.name === 'health_status'));
    assert.ok(serviceVersionCols.some((c) => c.name === 'health_reason'));
    const membershipIndex = db.prepare(`
      SELECT 1 FROM sqlite_master
      WHERE type = 'index' AND name = 'idx_fleet_hosts_membership'
    `).get();
    assert.ok(membershipIndex);
    db.close();
  });
});

describe('metrics', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('insertMetric and getLatestMetrics', () => {
    const ts = new Date().toISOString();
    insertMetric(db, ts, 'control-node', 'cpu_temp', 45.2, '°C', null);
    insertMetric(db, ts, 'control-node', 'mem_used_pct', 62, '%', null);

    const metrics = getLatestMetrics(db, 'control-node');
    assert.strictEqual(metrics.length, 2);
    assert.ok(metrics.some(m => m.metric === 'cpu_temp' && m.value === 45.2));
    assert.ok(metrics.some(m => m.metric === 'mem_used_pct' && m.value === 62));
    db.close();
  });

  it('insertMetric uses INSERT OR REPLACE (idempotent)', () => {
    const ts = '2025-01-01T12:00:00Z';
    insertMetric(db, ts, 'control-node', 'cpu_temp', 45, '°C', null);
    insertMetric(db, ts, 'control-node', 'cpu_temp', 46, '°C', null);

    const rows = db.prepare('SELECT * FROM metrics WHERE metric = ?').all('cpu_temp');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].value, 46);
    db.close();
  });

  it('insertMetrics batch insert', () => {
    const ts = new Date().toISOString();
    insertMetrics(db, [
      { timestamp: ts, host: 'nas', metric: 'disk_used_pct', value: 55, unit: '%' },
      { timestamp: ts, host: 'nas', metric: 'mem_used_pct', value: 70, unit: '%' },
    ]);

    const metrics = getLatestMetrics(db, 'nas');
    assert.strictEqual(metrics.length, 2);
    db.close();
  });

  it('getMetricHistory returns ordered results', () => {
    for (let i = 0; i < 5; i++) {
      const ts = new Date(Date.now() - (4 - i) * 60000).toISOString();
      insertMetric(db, ts, 'control-node', 'cpu_temp', 40 + i, '°C', null);
    }

    const from = new Date(Date.now() - 300000).toISOString();
    const to = new Date().toISOString();
    const history = getMetricHistory(db, 'control-node', 'cpu_temp', from, to);
    assert.strictEqual(history.length, 5);
    // Verify ascending order
    for (let i = 1; i < history.length; i++) {
      assert.ok(history[i].timestamp >= history[i - 1].timestamp);
    }
    db.close();
  });

  it('getLastCollectionTime returns only the latest successful cycle timestamp', () => {
    insertMetric(db, '2025-01-01T10:00:00Z', 'control-node', 'collector_success', 1, 'boolean', null);
    insertMetric(db, '2025-01-01T10:00:00Z', 'control-node', 'collector_last_run', 1735725600, 'epoch', null);
    insertMetric(db, '2025-01-01T12:00:00Z', 'control-node', 'cpu_temp', 40, '°C', null);
    const last = getLastCollectionTime(db, 'control-node');
    assert.strictEqual(last, '2025-01-01T10:00:00Z');
    db.close();
  });

  it('ignores sibling metrics and failed cycles when calculating freshness', () => {
    insertMetric(db, '2025-01-01T10:00:00Z', 'control-node', 'collector_success', 0, 'boolean', null);
    insertMetric(db, '2025-01-01T10:00:00Z', 'control-node', 'collector_last_run', 1735725600, 'epoch', null);
    insertMetric(db, '2025-01-01T12:00:00Z', 'control-node', 'cpu_temp', 40, '°C', null);
    assert.equal(getLastCollectionTime(db, 'control-node'), null);

    insertMetric(db, '2025-01-01T12:00:00Z', 'control-node', 'collector_success', 1, 'boolean', null);
    insertMetric(db, '2025-01-01T12:00:00Z', 'control-node', 'collector_last_run', 1735732800, 'epoch', null);
    assert.equal(getLastCollectionTime(db, 'control-node'), '2025-01-01T12:00:00Z');
    db.close();
  });

  it('getLastCollectionTime returns null for unknown host', () => {
    const last = getLastCollectionTime(db, 'nonexistent');
    assert.strictEqual(last, null);
    db.close();
  });

  it('stores and retrieves metadata as JSON', () => {
    const ts = new Date().toISOString();
    insertMetric(db, ts, 'control-node', 'cpu_temp', 45, '°C', { source: 'proc' });
    const metrics = getLatestMetrics(db, 'control-node');
    assert.strictEqual(JSON.parse(metrics[0].metadata).source, 'proc');
    db.close();
  });
});

describe('events', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('insertEvent and getRecentEvents', () => {
    const ts = new Date().toISOString();
    insertEvent(db, ts, 'control-node', 'security', 'info', 'SSH login', 'user root', 'collector');
    const events = getRecentEvents(db);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].title, 'SSH login');
    assert.strictEqual(events[0].source, 'collector');
    db.close();
  });

  it('getRecentEvents respects limit', () => {
    for (let i = 0; i < 30; i++) {
      insertEvent(db, new Date().toISOString(), 'h', 'system', 'info', `Event ${i}`, null, null);
    }
    const events = getRecentEvents(db, 5);
    assert.strictEqual(events.length, 5);
    db.close();
  });

  it('searchEvents filters by category and severity', () => {
    const ts = new Date().toISOString();
    insertEvent(db, ts, 'h', 'security', 'warning', 'Suspicious', null, null);
    insertEvent(db, ts, 'h', 'system', 'info', 'Normal', null, null);

    const security = searchEvents(db, { category: 'security' });
    assert.strictEqual(security.length, 1);
    assert.strictEqual(security[0].title, 'Suspicious');

    const warnings = searchEvents(db, { severity: 'warning' });
    assert.strictEqual(warnings.length, 1);
    db.close();
  });
});

describe('alerts', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('createAlert and getActiveAlerts', () => {
    createAlert(db, 'nas', 'backup', 'warning', 'Backup stale', 'TM > 3h');
    const alerts = getActiveAlerts(db);
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].title, 'Backup stale');
    assert.strictEqual(alerts[0].severity, 'warning');
    db.close();
  });

  it('createAlert deduplicates active alerts', () => {
    const id1 = createAlert(db, 'nas', 'backup', 'warning', 'Backup stale', 'detail');
    const id2 = createAlert(db, 'nas', 'backup', 'warning', 'Backup stale', 'detail 2');
    assert.strictEqual(id1, id2);
    const alerts = getActiveAlerts(db);
    assert.strictEqual(alerts.length, 1);
    db.close();
  });

  it('resolveAlert marks alert as resolved', () => {
    createAlert(db, 'nas', 'backup', 'warning', 'Backup stale', null);
    resolveAlert(db, 'nas', 'Backup stale');
    const active = getActiveAlerts(db);
    assert.strictEqual(active.length, 0);
    db.close();
  });

  it('acknowledgeAlert sets acknowledged flag', () => {
    const id = createAlert(db, 'nas', 'backup', 'warning', 'Test', null);
    acknowledgeAlert(db, id);
    const alerts = getActiveAlerts(db);
    assert.strictEqual(alerts[0].acknowledged, 1);
    db.close();
  });

  it('resolved alerts can be recreated', () => {
    createAlert(db, 'nas', 'backup', 'warning', 'Test', null);
    resolveAlert(db, 'nas', 'Test');
    createAlert(db, 'nas', 'backup', 'critical', 'Test', 'new detail');
    const alerts = getActiveAlerts(db);
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].severity, 'critical');
    db.close();
  });
});

describe('service versions', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('insertServiceVersion and getLatestServiceVersions', () => {
    insertServiceVersion(db, '2025-01-01T10:00:00Z', 'heimdall', 'control-node', 'abc123', 'def456', 3,
      null, null, 'unreachable', 'connection refused');
    insertServiceVersion(db, '2025-01-01T12:00:00Z', 'heimdall', 'control-node', 'def456', 'def456', 0,
      null, null, 'healthy', null);

    const versions = getLatestServiceVersions(db);
    assert.strictEqual(versions.length, 1);
    assert.strictEqual(versions[0].deployed_commit, 'def456');
    assert.strictEqual(versions[0].commits_behind, 0);
    assert.strictEqual(versions[0].health_status, 'healthy');
    db.close();
  });
});

describe('process snapshots', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('saveProcessSnapshot and getProcessSnapshot', () => {
    const procs = [{ user: 'root', cpu: 50, command: 'node' }];
    saveProcessSnapshot(db, 'control-node', 'cpu', procs);

    const snap = getProcessSnapshot(db, 'control-node', 'cpu');
    assert.ok(snap);
    assert.deepStrictEqual(JSON.parse(snap.processes), procs);
    db.close();
  });

  it('saveProcessSnapshot replaces previous for same host+sortBy', () => {
    saveProcessSnapshot(db, 'h', 'cpu', [{ cpu: 10 }]);
    saveProcessSnapshot(db, 'h', 'cpu', [{ cpu: 90 }]);

    const count = db.prepare('SELECT COUNT(*) as c FROM process_snapshots WHERE host = ? AND sort_by = ?').get('h', 'cpu');
    assert.strictEqual(count.c, 1);

    const snap = getProcessSnapshot(db, 'h', 'cpu');
    assert.deepStrictEqual(JSON.parse(snap.processes), [{ cpu: 90 }]);
    db.close();
  });
});

describe('isValidMetricHost', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('accepts the SSH-collected hosts', () => {
    assert.ok(isValidMetricHost(db, 'control-node'));
    assert.ok(isValidMetricHost(db, 'nas'));
  });

  it('rejects an unknown host', () => {
    assert.ok(!isValidMetricHost(db, 'bogus'));
  });

  it('accepts a fleet host once it has pushed telemetry', () => {
    handlePush(db, {
      authHeader: 'Bearer db-fleet-test-token',
      producerRegistryJson: JSON.stringify([{ id: 'm5-agent', token: 'db-fleet-test-token', hosts: ['m5'] }]),
      body: { hostname: 'm5', temp_cpu_c: 40 },
      now: Date.now(),
    });
    assert.ok(isValidMetricHost(db, 'm5'));
  });

  it('rejects malformed host strings', () => {
    assert.ok(!isValidMetricHost(db, '../etc'));
    assert.ok(!isValidMetricHost(db, 'Robert; DROP'));
    assert.ok(!isValidMetricHost(db, ''));
    assert.ok(!isValidMetricHost(db, 'A'));
    assert.ok(!isValidMetricHost(db, 'a'.repeat(100)));
  });
});

// #93 — reconcile snapshots to the current config so renamed/removed services
// stop rendering as stale cards without manual DB surgery.
describe('pruneServiceSnapshots', () => {
  const snap = (service) => ({
    service, kind: 'http-service', status: 'pass', descriptor: null,
    fetchedAt: '2026-07-02T00:00:00Z', reachable: true, schemaVersion: null,
    source: 'health', error: null,
  });

  it('deletes rows whose service is not in the keep list', () => {
    const db = tmpDb();
    for (const s of ['a', 'b', 'c']) upsertServiceSnapshot(db, snap(s));
    const removed = pruneServiceSnapshots(db, ['a', 'b']);
    assert.equal(removed, 1);
    assert.deepEqual(getServiceSnapshots(db).map((r) => r.service), ['a', 'b']);
    db.close();
  });

  it('is a no-op when the keep list is empty (never nukes the table)', () => {
    const db = tmpDb();
    for (const s of ['a', 'b']) upsertServiceSnapshot(db, snap(s));
    const removed = pruneServiceSnapshots(db, []);
    assert.equal(removed, 0);
    assert.equal(getServiceSnapshots(db).length, 2);
    db.close();
  });

  it('tolerates keep names that are absent from the table', () => {
    const db = tmpDb();
    upsertServiceSnapshot(db, snap('a'));
    const removed = pruneServiceSnapshots(db, ['a', 'ghost']);
    assert.equal(removed, 0);
    assert.deepEqual(getServiceSnapshots(db).map((r) => r.service), ['a']);
    db.close();
  });

  it('ignores non-string / empty keep entries without wiping everything', () => {
    const db = tmpDb();
    for (const s of ['a', 'b']) upsertServiceSnapshot(db, snap(s));
    // A keep list that degenerates to empty after filtering must be a no-op.
    const removed = pruneServiceSnapshots(db, [null, '', undefined]);
    assert.equal(removed, 0);
    assert.equal(getServiceSnapshots(db).length, 2);
    db.close();
  });

  // #97 secondary bug: a snapshot read back from the DB must expose fetchedAt
  // (camelCase) so the renderer's formatAge(v.fetchedAt) doesn't say "never".
  it('hydrates fetchedAt (camelCase) from the fetched_at column', () => {
    const db = tmpDb();
    upsertServiceSnapshot(db, snap('munin-memory'));
    const row = getServiceSnapshot(db, 'munin-memory');
    assert.equal(row.fetchedAt, '2026-07-02T00:00:00Z');
    db.close();
  });
});

// #97 — timer last-run state, read from the timer_* metrics drift.js persists.
describe('getLatestTimerRun', () => {
  const { insertMetrics } = require('../src/db');
  const seed = (db, service, { result, resultMeta, lastRun, nextRun, ts = '2026-07-02T00:00:00Z' }) => {
    const rows = [];
    if (result != null) rows.push({ timestamp: ts, host: 'control-node', metric: `timer_last_result_${service}`, value: result, unit: 'status', metadata: resultMeta });
    if (lastRun != null) rows.push({ timestamp: ts, host: 'control-node', metric: `timer_last_run_${service}`, value: 0, unit: 'timestamp', metadata: lastRun });
    if (nextRun != null) rows.push({ timestamp: ts, host: 'control-node', metric: `timer_next_run_${service}`, value: 0, unit: 'timestamp', metadata: nextRun });
    insertMetrics(db, rows);
  };

  it('returns null when no timer metrics exist for the service', () => {
    const db = tmpDb();
    assert.equal(getLatestTimerRun(db, 'nope'), null);
    db.close();
  });

  it('reads exit result, last-run and next-run for a service with hyphens', () => {
    const db = tmpDb();
    seed(db, 'brokkr-maintenance-os', { result: 1, resultMeta: 'ok', lastRun: '2026-07-02T03:00:00Z', nextRun: '2026-07-03T03:00:00Z' });
    const r = getLatestTimerRun(db, 'brokkr-maintenance-os');
    assert.equal(r.exitOk, true);
    assert.equal(r.lastResult, 'ok');
    assert.equal(r.lastRun, '2026-07-02T03:00:00Z');
    assert.equal(r.nextRun, '2026-07-03T03:00:00Z');
    db.close();
  });

  it('surfaces a non-zero exit as exitOk:false', () => {
    const db = tmpDb();
    seed(db, 'grimnir-validate', { result: 0, resultMeta: 'exit 1', lastRun: '2026-07-02T03:00:00Z' });
    const r = getLatestTimerRun(db, 'grimnir-validate');
    assert.equal(r.exitOk, false);
    assert.equal(r.lastResult, 'exit 1');
    db.close();
  });

  it('returns the most recent row when metrics accumulate over time', () => {
    const db = tmpDb();
    seed(db, 'skuld', { result: 0, resultMeta: 'exit 2', lastRun: '2026-07-01T06:00:00Z', ts: '2026-07-01T06:00:00Z' });
    seed(db, 'skuld', { result: 1, resultMeta: 'ok', lastRun: '2026-07-02T06:00:00Z', ts: '2026-07-02T06:00:00Z' });
    const r = getLatestTimerRun(db, 'skuld');
    assert.equal(r.exitOk, true);
    assert.equal(r.lastRun, '2026-07-02T06:00:00Z');
    db.close();
  });
});

describe('getMetricHistoryWithRollup — 30-day seam', () => {
  it('has no gap between rollups and un-rolled raw rows, and buckets raw hourly', () => {
    const db = tmpDb();
    const H = 3600 * 1000;
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const floorH = (ms) => Math.floor(ms / H) * H;
    // Rollups for days 20..8 ago, raw (never rolled up yet) from 8 days ago on.
    for (let h = 20 * 24; h > 8 * 24; h--) {
      db.prepare("INSERT INTO metrics_rollup (period,bucket,host,metric,min_value,max_value,avg_value,sample_count,unit) VALUES ('hourly',?,?,?,1,1,1,1,'percent')")
        .run(iso(floorH(now - h * H)).replace(/\.\d+Z$/, 'Z'), 'nas', 'cpu_pct');
    }
    const rows = [];
    for (let m = 8 * 24 * 60; m >= 0; m -= 5) rows.push({ timestamp: iso(now - m * 60000), host: 'nas', metric: 'cpu_pct', value: 5, unit: 'percent' });
    insertMetrics(db, rows);
    const out = getMetricHistoryWithRollup(db, 'nas', 'cpu_pct', iso(now - 30 * 24 * H), iso(now));
    const ts = out.map((r) => Date.parse(r.timestamp));
    // Strictly ordered, and no step bigger than ~1h + epsilon anywhere (no hole at the 7d mark).
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i] > ts[i - 1]);
    const maxGap = Math.max(...ts.slice(1).map((t, i) => t - ts[i]));
    assert.ok(maxGap <= H + 1000, `gap ${maxGap}`);
    assert.ok(out.length < 20 * 24 + 8 * 24 + 5, 'raw tail is hourly, not 5-minute');
    db.close();
  });
});
