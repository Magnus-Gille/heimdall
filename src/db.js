'use strict';

const Database = require('better-sqlite3');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { canonicalHost } = require('./host-identity');

const DEFAULT_DB_PATH = path.join(os.homedir(), '.heimdall', 'heimdall.db');

function canonicalJson(value) {
  return JSON.stringify(value, (_key, nested) => {
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return nested;
    return Object.fromEntries(Object.keys(nested).sort().map((key) => [key, nested[key]]));
  });
}

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        host TEXT NOT NULL,
        metric TEXT NOT NULL,
        value REAL,
        unit TEXT,
        metadata TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_metrics_unique ON metrics(host, metric, timestamp);
      CREATE INDEX IF NOT EXISTS idx_metrics_time ON metrics(timestamp);

      CREATE TABLE IF NOT EXISTS metrics_rollup (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        period TEXT NOT NULL,
        bucket TEXT NOT NULL,
        host TEXT NOT NULL,
        metric TEXT NOT NULL,
        min_value REAL,
        max_value REAL,
        avg_value REAL,
        sample_count INTEGER NOT NULL,
        unit TEXT,
        metadata TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_rollup_unique ON metrics_rollup(period, bucket, host, metric);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        host TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        detail TEXT,
        source TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_lookup ON events(category, timestamp);
      CREATE INDEX IF NOT EXISTS idx_events_severity ON events(severity, timestamp);

      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        host TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT,
        acknowledged INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(resolved_at) WHERE resolved_at IS NULL;

      CREATE TABLE IF NOT EXISTS service_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        checked_at TEXT NOT NULL,
        service TEXT NOT NULL,
        host TEXT NOT NULL,
        deployed_commit TEXT,
        latest_commit TEXT,
        commits_behind INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_service_versions_lookup ON service_versions(service, checked_at);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS process_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        host TEXT NOT NULL,
        sort_by TEXT NOT NULL,
        processes TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_process_snapshots_host ON process_snapshots(host, sort_by);
    `,
  },
  {
    // v2 platform rewrite: fleet telemetry (push-agent model).
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS fleet_hosts (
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

      CREATE TABLE IF NOT EXISTS fleet_metrics (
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
      CREATE INDEX IF NOT EXISTS idx_fleet_metrics_host_ts ON fleet_metrics(hostname, timestamp);
    `,
  },
  {
    // v2 platform: self-describing service contract — latest descriptor snapshot
    // per service (one row each; read at page render, written by the discovery poller).
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS service_snapshots (
        service TEXT PRIMARY KEY,
        kind TEXT,
        status TEXT,
        descriptor TEXT,
        fetched_at TEXT,
        reachable INTEGER,
        schema_version TEXT,
        source TEXT,
        error TEXT
      );
    `,
  },
  {
    // v2 platform: alert bus (P3). `dedup_key` collapses repeats at the bus
    // layer (the piece v1 lacked); `source` records who raised it (service /
    // engine / pushed). Both nullable — existing rows keep (host,title) dedup.
    version: 5,
    sql: `
      ALTER TABLE alerts ADD COLUMN dedup_key TEXT;
      ALTER TABLE alerts ADD COLUMN source TEXT;
      CREATE INDEX IF NOT EXISTS idx_alerts_dedup ON alerts(dedup_key) WHERE resolved_at IS NULL;
    `,
  },
  {
    // generic typed-panel ingest (#57): a producer POSTs one JSON blob and a
    // number/trend/table/status appears on its service page — zero Heimdall code
    // per panel. One row per (service, panel); `data` holds the kind-specific
    // payload as JSON. Latest push wins (INSERT OR REPLACE).
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS panels (
        service TEXT NOT NULL,
        panel TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT,
        unit TEXT,
        data TEXT,
        updated_at INTEGER,
        PRIMARY KEY (service, panel)
      );
      CREATE INDEX IF NOT EXISTS idx_panels_service ON panels(service);
    `,
  },
  {
    // Critical-alert delivery outbox (#2). Delivery state lives on the alert row:
    // active-row dedup therefore suppresses repeats, while resolve + recurrence
    // creates a fresh pending row. Existing critical rows are marked backfilled
    // so enabling the feature cannot replay every already-active incident.
    version: 7,
    sql: `
      ALTER TABLE alerts ADD COLUMN notification_sent_at TEXT;
      ALTER TABLE alerts ADD COLUMN notification_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE alerts ADD COLUMN notification_last_error TEXT;
      ALTER TABLE alerts ADD COLUMN notification_next_attempt_at TEXT;
      UPDATE alerts
      SET notification_sent_at = 'backfilled'
      WHERE severity = 'critical' AND resolved_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_alerts_notification_pending
      ON alerts(severity, resolved_at, notification_sent_at, notification_next_attempt_at);
    `,
  },
  {
    // Alert observability + honest drift state.
    //
    // `alerts.last_observed_at` records the last time a condition was actually
    // RE-ASSERTED (not merely when the alert was first raised). It is what lets
    // alert-reaper.js close alerts whose host/metric series has disappeared —
    // the zombie class that kept "mem_used_pct % threshold on huginmunin" firing
    // after that host identity stopped reporting. Backfilled from created_at so
    // existing rows have a defensible starting observation.
    //
    // `service_versions.drift_state` replaces the `commits_behind = -1` sentinel
    // with an explicit 'up-to-date'|'drift'|'ahead'|'unknown', so an
    // instrumentation failure (no .git in the deploy path, /health without a
    // commit) can no longer be rendered or alerted as drift. `drift_reason`
    // carries the human explanation for an unknown.
    version: 8,
    sql: `
      ALTER TABLE alerts ADD COLUMN last_observed_at TEXT;
      UPDATE alerts SET last_observed_at = created_at WHERE last_observed_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_alerts_observed ON alerts(last_observed_at) WHERE resolved_at IS NULL;

      ALTER TABLE service_versions ADD COLUMN drift_state TEXT;
      ALTER TABLE service_versions ADD COLUMN drift_reason TEXT;
    `,
  },
  {
    // Read-only Brokkr maintenance evidence. One current observation per
    // bounded producer; the authoritative journal remains in Brokkr.
    version: 9,
    sql: `
      CREATE TABLE IF NOT EXISTS maintenance_execution_results (
        source_id TEXT PRIMARY KEY CHECK (source_id = 'brokkr-maintenance'),
        valid_until TEXT NOT NULL,
        received_at TEXT NOT NULL,
        result TEXT NOT NULL,
        execution_epoch INTEGER,
        state TEXT NOT NULL CHECK (state IN ('valid', 'unsupported')),
        schema_version TEXT NOT NULL,
        CHECK (
          (state = 'valid' AND execution_epoch IS NOT NULL
            AND typeof(execution_epoch) = 'integer'
            AND execution_epoch >= 1 AND schema_version = 'v1')
          OR
          (state = 'unsupported' AND schema_version <> 'v1')
        )
      );
    `,
  },
  {
    // Fleet agent version persistence (#4). Keep the raw per-push observation
    // in `fleet_metrics` and the latest host snapshot in `fleet_hosts`.
    // Older rows remain NULL so legacy payloads render as unknown, never drift.
    version: 10,
    run(db) {
      if (hasTable(db, 'fleet_metrics') && !hasColumn(db, 'fleet_metrics', 'agent_version')) {
        db.exec('ALTER TABLE fleet_metrics ADD COLUMN agent_version TEXT');
      }
      if (hasTable(db, 'fleet_hosts') && !hasColumn(db, 'fleet_hosts', 'agent_version')) {
        db.exec('ALTER TABLE fleet_hosts ADD COLUMN agent_version TEXT');
      }
    },
  },
  {
    // Persist the health-probe outcome separately from deployment identity.
    // A deploy stamp remains useful drift evidence, but must never imply that
    // the service answered its health probe.
    version: 11,
    run(db) {
      if (hasTable(db, 'service_versions') && !hasColumn(db, 'service_versions', 'health_status')) {
        db.exec('ALTER TABLE service_versions ADD COLUMN health_status TEXT');
      }
      if (hasTable(db, 'service_versions') && !hasColumn(db, 'service_versions', 'health_reason')) {
        db.exec('ALTER TABLE service_versions ADD COLUMN health_reason TEXT');
      }
    },
  },
  {
    // Fleet membership lifecycle (#56). `fleet_hosts` is a telemetry index,
    // not the membership authority: configured rows are the displayed fleet;
    // observed-only rows remain for history and can be explained as retired.
    // Keep these fields additive so existing fleet_metrics history is untouched.
    version: 12,
    run(db) {
      if (hasTable(db, 'fleet_hosts')) {
        if (!hasColumn(db, 'fleet_hosts', 'membership_state')) {
          db.exec("ALTER TABLE fleet_hosts ADD COLUMN membership_state TEXT NOT NULL DEFAULT 'observed'");
        }
        if (!hasColumn(db, 'fleet_hosts', 'alias_of')) {
          db.exec('ALTER TABLE fleet_hosts ADD COLUMN alias_of TEXT');
        }
        if (!hasColumn(db, 'fleet_hosts', 'retired_at')) {
          db.exec('ALTER TABLE fleet_hosts ADD COLUMN retired_at TEXT');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_fleet_hosts_membership ON fleet_hosts(membership_state)');
      }
    },
  },
  {
    // Latest validated Brokkr supervision audit. Heimdall is a read-only
    // projection consumer; Brokkr remains the audit and failure-delivery
    // authority. Keep one bounded current snapshot rather than raw journals.
    version: 13,
    sql: `
      CREATE TABLE IF NOT EXISTS systemd_supervision_audits (
        source_id TEXT PRIMARY KEY CHECK (source_id = 'brokkr-systemd-supervision'),
        observed_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        audit TEXT NOT NULL,
        schema_version TEXT NOT NULL CHECK (schema_version = 'v1')
      );
    `,
  },
  {
    // Bounded, content-free synthetic journey history (#49). The payload is a
    // closed diagnostic contract; no prompt, task, file, or memory content is
    // accepted by the validator before insertion.
    version: 14,
    sql: `
      CREATE TABLE IF NOT EXISTS synthetic_journeys (
        journey_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        producer TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        outcome TEXT NOT NULL,
        runner_outcome TEXT NOT NULL,
        latency_ms INTEGER,
        payload TEXT NOT NULL,
        PRIMARY KEY (journey_id, attempt_id)
      );
      CREATE INDEX IF NOT EXISTS idx_synthetic_journeys_observed
        ON synthetic_journeys(journey_id, observed_at DESC, attempt_id DESC);
    `,
  },
  {
    // Code-health evidence is an additive local history store. Objective
    // snapshots retain for six calendar months; subjective records carry the
    // authoritative Munin expiry and are removed locally at that boundary.
    // Raw producer archives are parsed in memory and are never stored here.
    version: 15,
    sql: `
      CREATE TABLE IF NOT EXISTS code_health_objective_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        source_run_id INTEGER NOT NULL CHECK (source_run_id > 0),
        source_attempt INTEGER NOT NULL CHECK (source_attempt > 0),
        artifact_sha256 TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        supersedes_ref TEXT,
        correction_ref TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_code_health_objective_repo_time
        ON code_health_objective_snapshots(repo_owner, repo_name, observed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_code_health_objective_expiry
        ON code_health_objective_snapshots(expires_at);
      CREATE TABLE IF NOT EXISTS code_health_objective_gaps (
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        source_run_id INTEGER NOT NULL CHECK (source_run_id > 0),
        source_attempt INTEGER NOT NULL CHECK (source_attempt > 0),
        slot_ref TEXT NOT NULL,
        gap_at TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('missing-expected-slot', 'artifact-missing')),
        PRIMARY KEY (repo_owner, repo_name, source_run_id, source_attempt, slot_ref)
      );
      CREATE INDEX IF NOT EXISTS idx_code_health_objective_gaps_expiry
        ON code_health_objective_gaps(expires_at);
      CREATE INDEX IF NOT EXISTS idx_code_health_objective_gaps_repo_time
        ON code_health_objective_gaps(repo_owner, repo_name, gap_at DESC);

      CREATE TABLE IF NOT EXISTS code_health_subjective_sources (
        source_id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        producer_principal_id TEXT NOT NULL,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        rubric_version TEXT NOT NULL,
        watermark TEXT NOT NULL,
        total_records INTEGER NOT NULL CHECK (total_records >= 0),
        reconciled_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS code_health_subjective_records (
        source_id TEXT NOT NULL,
        record_id TEXT NOT NULL,
        record_kind TEXT NOT NULL CHECK (record_kind IN ('observation', 'assessment')),
        record_role TEXT NOT NULL CHECK (record_role IN ('record', 'context')),
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        classification TEXT NOT NULL CHECK (classification IN ('public', 'internal', 'client-confidential', 'client-restricted')),
        payload_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (source_id, record_id)
      );
      CREATE INDEX IF NOT EXISTS idx_code_health_subjective_repo_task
        ON code_health_subjective_records(source_id, repo_owner, repo_name, task_id, observed_at);
      CREATE INDEX IF NOT EXISTS idx_code_health_subjective_expiry
        ON code_health_subjective_records(expires_at);

      CREATE TABLE IF NOT EXISTS code_health_audit (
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
      CREATE INDEX IF NOT EXISTS idx_code_health_audit_time
        ON code_health_audit(event_at DESC);
      CREATE INDEX IF NOT EXISTS idx_code_health_audit_source
        ON code_health_audit(source_id, id DESC);
    `,
  },
  {
    // Objective collection bookkeeping. One row per handled workflow run
    // attempt: `admitted` rows are settled and skipped by later scans, while
    // `rejected` rows stay unsettled and are retried every cycle. Rows expire
    // well beyond the 30-day provider listing window, so pruning can never make
    // an in-window run look unhandled. The audit status set gains `current`
    // (a complete scan with nothing new to admit); SQLite cannot widen a CHECK
    // constraint in place, so the audit table is rebuilt with its rows intact.
    version: 16,
    run(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS code_health_objective_runs (
          repo_owner TEXT NOT NULL,
          repo_name TEXT NOT NULL,
          run_id INTEGER NOT NULL CHECK (run_id > 0),
          attempt INTEGER NOT NULL CHECK (attempt > 0),
          outcome TEXT NOT NULL CHECK (outcome IN ('admitted', 'rejected')),
          reason_code TEXT CHECK (reason_code IS NULL OR reason_code IN (
            'transport-provenance-invalid', 'artifact-download-failed', 'artifact-size-mismatch',
            'artifact-parse-rejected', 'admission-rejected')),
          artifact_id INTEGER CHECK (artifact_id IS NULL OR artifact_id > 0),
          run_created_at TEXT,
          first_handled_at TEXT NOT NULL,
          last_handled_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          PRIMARY KEY (repo_owner, repo_name, run_id, attempt)
        );
        CREATE INDEX IF NOT EXISTS idx_code_health_objective_runs_expiry
          ON code_health_objective_runs(expires_at);
        CREATE INDEX IF NOT EXISTS idx_code_health_objective_runs_outcome
          ON code_health_objective_runs(repo_owner, repo_name, outcome, last_handled_at DESC);
      `);
      const audit = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'code_health_audit'").get();
      if (audit && audit.sql.includes("'current'")) return;
      // AUTOINCREMENT never reuses an id, even after the highest rows were
      // deleted. The rebuilt table would restart from its highest copied row,
      // so the old high-water mark is carried over explicitly.
      const sequence = "SELECT seq FROM sqlite_sequence WHERE name = 'code_health_audit'";
      const priorSequence = db.prepare(sequence).get()?.seq ?? 0;
      db.exec(`
        CREATE TABLE code_health_audit_v16 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_at TEXT NOT NULL,
          source_id TEXT,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('objective', 'subjective', 'retention')),
          operation TEXT NOT NULL CHECK (operation IN ('admit', 'reconcile', 'expire')),
          status TEXT NOT NULL CHECK (status IN ('committed', 'current', 'rejected', 'unavailable', 'disabled', 'unconfigured', 'incomplete', 'no-artifacts')),
          repo_owner TEXT,
          repo_name TEXT,
          record_count INTEGER NOT NULL DEFAULT 0 CHECK (record_count >= 0)
        );
        INSERT INTO code_health_audit_v16
          (id, event_at, source_id, source_kind, operation, status, repo_owner, repo_name, record_count)
          SELECT id, event_at, source_id, source_kind, operation, status, repo_owner, repo_name, record_count
          FROM code_health_audit;
        DROP TABLE code_health_audit;
        ALTER TABLE code_health_audit_v16 RENAME TO code_health_audit;
        CREATE INDEX IF NOT EXISTS idx_code_health_audit_time
          ON code_health_audit(event_at DESC);
        CREATE INDEX IF NOT EXISTS idx_code_health_audit_source
          ON code_health_audit(source_id, id DESC);
      `);
      const rebuiltSequence = db.prepare(sequence).get();
      if (!rebuiltSequence) {
        if (priorSequence > 0) {
          db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('code_health_audit', ?)").run(priorSequence);
        }
      } else if (rebuiltSequence.seq < priorSequence) {
        db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'code_health_audit'").run(priorSequence);
      }
    },
  },
  {
    // Daily reminder for critical alerts that stay open (HEIM-117). A critical
    // alert notified once and then left open for days was silent. Reminders are
    // due REMINDER_INTERVAL after notification_sent_at, so every already-notified
    // open alert is re-stamped to "now" here: the first start after deploy must
    // not replay every standing incident at once.
    version: 17,
    run(db) {
      const hasAlerts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'alerts'").get();
      if (!hasAlerts) return;
      db.prepare(`
        UPDATE alerts SET notification_sent_at = ?
        WHERE severity = 'critical' AND resolved_at IS NULL
          AND notification_sent_at IS NOT NULL AND notification_sent_at <> 'backfilled'
      `).run(new Date().toISOString());
    },
  },
  {
    // Index fleet_metrics by (hostname, received_at DESC, id DESC) so latest
    // per-host lookups and sparkline queries use O(log N) index seeks instead
    // of scanning the entire table on every page load.
    version: 18,
    run(db) {
      if (!hasTable(db, 'fleet_metrics')) return;
      db.exec('CREATE INDEX IF NOT EXISTS idx_fleet_metrics_host_received ON fleet_metrics(hostname, received_at DESC, id DESC)');
    },
  },
];

function openDatabase(dbPath) {
  const resolvedPath = dbPath || process.env.DB_PATH || DEFAULT_DB_PATH;
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(resolvedPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  migrate(db);
  return db;
}

function hasTable(db, name) {
  return !!db.prepare(`
    SELECT 1
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(name);
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (const m of MIGRATIONS) {
    if (m.version > current) {
      // Atomic per migration: DDL + the user_version bump commit together, so a
      // crash mid-migration rolls back cleanly and the next boot retries from a
      // consistent state (matters for non-idempotent ALTER TABLE migrations).
      db.transaction(() => {
        if (typeof m.run === 'function') m.run(db);
        else db.exec(m.sql);
        db.pragma(`user_version = ${m.version}`);
      })();
    }
  }
}

// --- Query helpers ---

function insertMetric(db, timestamp, host, metric, value, unit, metadata) {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO metrics (timestamp, host, metric, value, unit, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  stmt.run(timestamp, host, metric, value, unit, metadata ? JSON.stringify(metadata) : null);
}

function insertMetrics(db, rows) {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO metrics (timestamp, host, metric, value, unit, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const tx = db.transaction((rows) => {
    for (const r of rows) {
      stmt.run(r.timestamp, r.host, r.metric, r.value, r.unit, r.metadata ? JSON.stringify(r.metadata) : null);
    }
  });
  tx(rows);
}

function getLatestMetrics(db, host) {
  // Use an index skip-scan over idx_metrics_unique(host, metric, timestamp)
  // rather than a full-table GROUP BY scan (~100x faster on 500k+ row DBs).
  const names = db.prepare(`
    WITH RECURSIVE m(metric) AS (
      SELECT MIN(metric) FROM metrics WHERE host = ?
      UNION ALL
      SELECT (SELECT MIN(metric) FROM metrics WHERE host = ? AND metric > m.metric)
      FROM m WHERE m.metric IS NOT NULL
    )
    SELECT metric FROM m WHERE metric IS NOT NULL
  `).all(host, host);
  if (names.length === 0) return [];
  const latestStmt = db.prepare(`
    SELECT metric, value, unit, metadata, timestamp, timestamp as latest
    FROM metrics
    WHERE host = ? AND metric = ?
    ORDER BY timestamp DESC
    LIMIT 1
  `);
  const rows = [];
  for (const { metric } of names) {
    const row = latestStmt.get(host, metric);
    if (row) rows.push(row);
  }
  return rows;
}

/** Return the stored host ids that belong to a canonical chart identity. */
function metricHostNames(host, aliases = {}) {
  const canonical = canonicalHost(host, aliases);
  const names = new Set([host, canonical]);
  if (aliases && typeof aliases === 'object') {
    for (const alias of Object.keys(aliases)) {
      if (canonicalHost(alias, aliases) === canonical) names.add(alias);
    }
  }
  return [...names].filter((name) => typeof name === 'string' && name.length > 0);
}

function metricHostClause(host, aliases = {}) {
  const hosts = metricHostNames(host, aliases);
  return {
    sql: hosts.map(() => '?').join(', '),
    params: hosts,
  };
}

function getMetricHistory(db, host, metric, fromTime, toTime, aliases = {}) {
  const hostClause = metricHostClause(host, aliases);
  return db.prepare(`
    SELECT timestamp, value FROM metrics
    WHERE host IN (${hostClause.sql}) AND metric = ? AND timestamp >= ? AND timestamp <= ?
    ORDER BY timestamp ASC
  `).all(...hostClause.params, metric, fromTime, toTime);
}

function getMetricHistoryWithRollup(db, host, metric, fromTime, toTime, aliases = {}) {
  // Use raw data for recent queries, rollups for older data
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

  if (fromTime >= sevenDaysAgo) {
    return getMetricHistory(db, host, metric, fromTime, toTime, aliases);
  }

  const hostClause = metricHostClause(host, aliases);

  // The raw/rollup seam is wherever raw data actually begins, not a fixed
  // now-7d cut: maintenance only rolls up once a day, so raw rows can still
  // exist (without a rollup) for up to a day (or longer if a run was missed)
  // past the 7-day mark.
  const oldestRaw = db.prepare(`
    SELECT MIN(timestamp) AS t FROM metrics
    WHERE host IN (${hostClause.sql}) AND metric = ? AND timestamp >= ? AND timestamp <= ?
  `).get(...hostClause.params, metric, fromTime, toTime).t;
  const seam = oldestRaw || toTime;

  const rollups = db.prepare(`
    SELECT bucket as timestamp, avg_value as value FROM metrics_rollup
    WHERE host IN (${hostClause.sql}) AND metric = ? AND period = 'hourly'
      AND bucket >= ? AND bucket < ?
    ORDER BY bucket ASC
  `).all(...hostClause.params, metric, fromTime, seam);

  // Long-range view: average the raw tail into hourly points so the recent
  // week does not dominate (and bloat) the series next to hourly rollups.
  const raw = db.prepare(`
    SELECT strftime('%Y-%m-%dT%H:00:00Z', timestamp) AS timestamp, AVG(value) AS value
    FROM metrics
    WHERE host IN (${hostClause.sql}) AND metric = ? AND timestamp >= ? AND timestamp <= ?
      AND value IS NOT NULL
    GROUP BY strftime('%Y-%m-%dT%H:00:00Z', timestamp)
    ORDER BY timestamp ASC
  `).all(...hostClause.params, metric, seam, toTime);

  return [...rollups, ...raw];
}

function insertEvent(db, timestamp, host, category, severity, title, detail, source) {
  db.prepare(`
    INSERT INTO events (timestamp, host, category, severity, title, detail, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(timestamp, host, category, severity, title, detail || null, source || null);
}

function getRecentEvents(db, limit = 20) {
  return db.prepare(`
    SELECT * FROM events ORDER BY timestamp DESC LIMIT ?
  `).all(limit);
}

function searchEvents(db, { category, severity, from, to, limit = 50 }) {
  let sql = 'SELECT * FROM events WHERE 1=1';
  const params = [];
  if (category) { sql += ' AND category = ?'; params.push(category); }
  if (severity) { sql += ' AND severity = ?'; params.push(severity); }
  if (from) { sql += ' AND timestamp >= ?'; params.push(from); }
  if (to) { sql += ' AND timestamp <= ?'; params.push(to); }
  sql += ' ORDER BY timestamp DESC LIMIT ?';
  params.push(limit);
  return db.prepare(sql).all(...params);
}

function getActiveAlerts(db) {
  return db.prepare(`
    SELECT * FROM alerts WHERE resolved_at IS NULL ORDER BY created_at DESC
  `).all();
}

/**
 * Active alerts the user hasn't dismissed. The Alerts tab + nav badge read this,
 * NOT getActiveAlerts: a dismissed (acknowledged) alert is suppressed from the UI
 * even though it stays "active" for status aggregation. Because acknowledge does
 * NOT clear the row, the alert engine's re-fire (an UPDATE of the existing active
 * row — see createAlert) preserves `acknowledged`, so a dismissed deploy-drift
 * warning stays hidden across collector cycles instead of bouncing back. Only a
 * genuine resolve-then-recur inserts a fresh row (acknowledged=0) and resurfaces.
 */
function getUnacknowledgedAlerts(db) {
  return db.prepare(`
    SELECT * FROM alerts
    WHERE resolved_at IS NULL AND (acknowledged IS NULL OR acknowledged = 0)
    ORDER BY created_at DESC
  `).all();
}

function createAlert(db, host, category, severity, title, detail, opts = {}) {
  const dedupKey = opts && typeof opts.dedup_key === 'string' && opts.dedup_key ? opts.dedup_key : null;
  const source = opts && typeof opts.source === 'string' && opts.source ? opts.source : null;

  // Dedup identity: by dedup_key when supplied (bus-layer collapse), else the
  // legacy (host, title) pair — so existing 6-arg callers are unchanged.
  const existing = dedupKey
    ? db.prepare('SELECT id FROM alerts WHERE dedup_key = ? AND resolved_at IS NULL').get(dedupKey)
    : db.prepare('SELECT id FROM alerts WHERE host = ? AND title = ? AND resolved_at IS NULL').get(host, title);
  if (existing) {
    // Refresh the active row so an escalation (e.g. warning→critical, or new
    // detail) with the same identity is reflected — latest push wins. Crossing
    // the critical boundary resets delivery state atomically in this same SQL
    // statement; concurrent collector/ingest processes therefore cannot leave a
    // warning marker attached to a newly critical row (or vice versa).
    db.prepare(`
      UPDATE alerts
      SET host = @host,
          category = @category,
          severity = @severity,
          title = @title,
          detail = @detail,
          source = @source,
          last_observed_at = @observedAt,
          notification_sent_at = CASE
            WHEN severity <> @severity AND (severity = 'critical' OR @severity = 'critical')
              THEN NULL ELSE notification_sent_at END,
          notification_attempts = CASE
            WHEN severity <> @severity AND (severity = 'critical' OR @severity = 'critical')
              THEN 0 ELSE notification_attempts END,
          notification_last_error = CASE
            WHEN severity <> @severity AND (severity = 'critical' OR @severity = 'critical')
              THEN NULL ELSE notification_last_error END,
          notification_next_attempt_at = CASE
            WHEN severity <> @severity AND (severity = 'critical' OR @severity = 'critical')
              THEN NULL ELSE notification_next_attempt_at END
      WHERE id = @id
    `).run({
      id: existing.id,
      host,
      category,
      severity,
      title,
      detail: detail || null,
      source,
      // Every re-assertion refreshes the observation stamp. This is the signal
      // alert-reaper.js uses to tell a live alert from an orphaned one whose
      // evaluator no longer runs (see src/alert-reaper.js).
      observedAt: new Date().toISOString(),
    });
    return existing.id;
  }

  const nowIso = new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO alerts (created_at, host, category, severity, title, detail, dedup_key, source, last_observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(nowIso, host, category, severity, title, detail || null, dedupKey, source, nowIso);
  return result.lastInsertRowid;
}

function resolveAlert(db, host, title) {
  db.prepare(`
    UPDATE alerts SET resolved_at = ? WHERE host = ? AND title = ? AND resolved_at IS NULL
  `).run(new Date().toISOString(), host, title);
}

/** Resolve all active alerts sharing a dedup_key. Returns the number resolved. */
function resolveAlertByDedupKey(db, dedupKey) {
  if (!dedupKey) return 0;
  const info = db.prepare(
    'UPDATE alerts SET resolved_at = ? WHERE dedup_key = ? AND resolved_at IS NULL'
  ).run(new Date().toISOString(), dedupKey);
  return info.changes;
}

function acknowledgeAlert(db, id) {
  db.prepare('UPDATE alerts SET acknowledged = 1 WHERE id = ?').run(id);
}

/** Resolve (dismiss) a single active alert by id. Returns true if a row was resolved. */
function resolveAlertById(db, id) {
  const info = db.prepare(
    'UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL'
  ).run(new Date().toISOString(), id);
  return info.changes > 0;
}

/** Pending, retry-due critical alerts. Repeated active observations share one row. */
const REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

function getPendingCriticalAlertNotifications(db, nowIso, limit = 3) {
  // 'backfilled' (pre-outbox rows) sorts after any ISO timestamp, so it never
  // becomes a reminder.
  const reminderCutoffIso = new Date(Date.parse(nowIso) - REMINDER_INTERVAL_MS).toISOString();
  return db.prepare(`
    SELECT id, host, category, severity, title, detail, source,
           notification_attempts, notification_sent_at
    FROM alerts
    WHERE resolved_at IS NULL
      AND severity = 'critical'
      AND (
        notification_sent_at IS NULL
        OR ((acknowledged IS NULL OR acknowledged = 0) AND notification_sent_at <= ?)
      )
      AND (notification_next_attempt_at IS NULL OR notification_next_attempt_at <= ?)
    ORDER BY (notification_sent_at IS NOT NULL) ASC, created_at ASC, id ASC
    LIMIT ?
  `).all(reminderCutoffIso, nowIso, limit);
}

/**
 * Critical alerts the notification channel keeps failing to deliver (two or
 * more failed attempts, last attempt still an error). When this is non-empty
 * the alarm channel itself is broken, which must be visible without the channel.
 */
function getAlertDeliveryTrouble(db) {
  const rows = db.prepare(`
    SELECT notification_last_error AS error, COUNT(*) AS n, MIN(created_at) AS since
    FROM alerts
    WHERE resolved_at IS NULL
      AND severity = 'critical'
      AND notification_attempts >= 2
      AND notification_last_error IS NOT NULL
      AND NOT (notification_sent_at IS NOT NULL AND COALESCE(acknowledged, 0) = 1)
    GROUP BY notification_last_error
    ORDER BY n DESC
  `).all();
  if (rows.length === 0) return null;
  return {
    count: rows.reduce((sum, r) => sum + r.n, 0),
    lastError: rows[0].error,
    since: rows.map((r) => r.since).sort()[0],
  };
}

function markCriticalAlertNotificationSent(db, id, sentAt) {
  db.prepare(`
    UPDATE alerts
    SET notification_sent_at = ?,
        notification_attempts = 0,
        notification_last_error = NULL,
        notification_next_attempt_at = NULL
    WHERE id = ?
  `).run(sentAt, id);
}

function markCriticalAlertNotificationFailed(db, id, errorClass, nextAttemptAt) {
  db.prepare(`
    UPDATE alerts
    SET notification_attempts = notification_attempts + 1,
        notification_last_error = ?,
        notification_next_attempt_at = ?
    WHERE id = ?
  `).run(errorClass, nextAttemptAt, id);
}

function insertServiceVersion(
  db, checkedAt, service, host, deployedCommit, latestCommit, commitsBehind,
  driftState, driftReason, healthStatus, healthReason
) {
  db.prepare(`
    INSERT INTO service_versions
      (checked_at, service, host, deployed_commit, latest_commit, commits_behind,
       drift_state, drift_reason, health_status, health_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(checkedAt, service, host, deployedCommit, latestCommit, commitsBehind,
    driftState || null, driftReason || null, healthStatus || null, healthReason || null);
}

function getLatestServiceVersions(db) {
  return db.prepare(`
    SELECT sv.* FROM service_versions sv
    INNER JOIN (
      SELECT service, MAX(checked_at) as max_checked
      FROM service_versions
      GROUP BY service
    ) latest ON sv.service = latest.service AND sv.checked_at = latest.max_checked
    ORDER BY sv.service
  `).all();
}

function getDriftHistory(db, limitPerService = 24) {
  return db.prepare(`
    SELECT service, host, checked_at, deployed_commit, latest_commit, commits_behind,
           drift_state, drift_reason, health_status, health_reason
    FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY service ORDER BY checked_at DESC) as rn
      FROM service_versions
    )
    WHERE rn <= ?
    ORDER BY service ASC, checked_at DESC
  `).all(limitPerService);
}

function getLastCollectionTime(db, host) {
  // A sibling metric can be written by a partial/frozen probe and must not
  // make a host look freshly collected. Only a cycle-health row, joined to a
  // successful full collector cycle, is authoritative here.
  const healthMetric = host === 'control-node'
    ? 'collector_last_run'
    : host === 'nas' ? 'collector_probe_nas' : null;
  if (!healthMetric) return null;
  const row = db.prepare(`
    SELECT MAX(health.timestamp) as last
    FROM metrics health
    INNER JOIN metrics cycle
      ON cycle.host = 'control-node'
     AND cycle.metric = 'collector_success'
     AND cycle.timestamp = health.timestamp
     AND cycle.value = 1
    WHERE health.host = ? AND health.metric = ?
      AND (? = 'control-node' OR health.value = 1)
  `).get(host, healthMetric, host);
  return row ? row.last : null;
}

function saveProcessSnapshot(db, host, sortBy, processes) {
  // Keep only latest per host+sortBy
  db.prepare('DELETE FROM process_snapshots WHERE host = ? AND sort_by = ?').run(host, sortBy);
  db.prepare(`
    INSERT INTO process_snapshots (timestamp, host, sort_by, processes)
    VALUES (?, ?, ?, ?)
  `).run(new Date().toISOString(), host, sortBy, JSON.stringify(processes));
}

function getProcessSnapshot(db, host, sortBy) {
  return db.prepare(`
    SELECT * FROM process_snapshots WHERE host = ? AND sort_by = ?
    ORDER BY timestamp DESC LIMIT 1
  `).get(host, sortBy);
}

// --- Fleet (push-agent telemetry) ---

/**
 * Normalize an always_on value to 0/1, accepting booleans, 0/1, and the
 * strings "0"/"false"/"1"/"true" (config files and fixtures supply all of
 * these). Default is 1 (always-on) when unset/undefined. Crucially `0` and
 * "0"/"false" map to 0 — otherwise a non-always-on host would false-alarm.
 */
function normAlwaysOn(v) {
  if (v === undefined || v === null) return 1;
  return (v === false || v === 0 || v === '0' || v === 'false') ? 0 : 1;
}

/**
 * Seed/refresh a host's CONFIG fields (label/role/always_on) from
 * heimdall.config.json. Does not touch dynamic fields (last_seen/os/ip).
 */
function upsertFleetHostConfig(db, { hostname, label, role, always_on }) {
  db.prepare(`
    INSERT INTO fleet_hosts (hostname, label, role, always_on, membership_state, retired_at, alias_of)
    VALUES (@hostname, @label, @role, @always_on, 'configured', NULL, NULL)
    ON CONFLICT(hostname) DO UPDATE SET
      label = excluded.label,
      role = excluded.role,
      always_on = excluded.always_on,
      membership_state = 'configured',
      retired_at = NULL,
      alias_of = NULL
  `).run({
    hostname,
    label: label ?? hostname,
    role: role ?? null,
    always_on: normAlwaysOn(always_on),
  });
}

/**
 * Reconcile the desired fleet membership from the config overlay.
 *
 * The config list is the source of truth for the live fleet. Rows discovered
 * by telemetry but absent from that list are deliberately retained as
 * `retired` rows: deleting them would destroy the host's metric history, while
 * leaving them configured would inflate fleet counts and create false alert
 * authority. Alias rows point at the canonical configured identity so a rename
 * remains explainable without rewriting history.
 */
function reconcileFleetHostConfig(db, configuredHosts = [], aliases = {}, now = Date.now()) {
  const desired = new Map();
  for (const host of Array.isArray(configuredHosts) ? configuredHosts : []) {
    if (!host || typeof host.hostname !== 'string' || !host.hostname) continue;
    const hostname = canonicalHost(host.hostname, aliases);
    if (!desired.has(hostname)) desired.set(hostname, { ...host, hostname });
  }
  const nowIso = new Date(now).toISOString();

  return db.transaction(() => {
    const rows = db.prepare('SELECT hostname, membership_state, alias_of, retired_at FROM fleet_hosts').all();
    const desiredNames = new Set(desired.keys());

    for (const row of rows) {
      if (desiredNames.has(row.hostname)) continue;
      const canonical = canonicalHost(row.hostname, aliases);
      const aliasOf = desiredNames.has(canonical) ? canonical : null;
      db.prepare(`
        UPDATE fleet_hosts
        SET membership_state = 'retired',
            retired_at = COALESCE(retired_at, ?),
            alias_of = COALESCE(?, alias_of)
        WHERE hostname = ?
      `).run(nowIso, aliasOf, row.hostname);
    }

    for (const host of desired.values()) upsertFleetHostConfig(db, host);

    return {
      configured: desired.size,
      retired: rows.filter((row) => !desiredNames.has(row.hostname)).length,
    };
  })();
}

const FLEET_SERIES_COLS = new Set(['cpu_pct', 'ram_used_pct', 'temp_cpu_c', 'temp_gpu_c', 'load_1']);

/**
 * Persist one fleet push: inserts a fleet_metrics row, upserts the host's
 * dynamic fields (os/platform/ip/last_seen), and fans the scalar metrics into
 * the generic `metrics` table so the existing chart endpoint works for fleet
 * hosts too. `p` is a validated/normalized payload; `receivedAt` is ISO.
 */
function recordFleetPush(db, p, receivedAt, opts = {}) {
  const ts = p.ts || receivedAt;
  // Capability evidence and bounded systemd/model-server metadata are stored
  // alongside the existing extensible telemetry map without altering schema.
  // None of them confer topology/workload authority on Heimdall.
  const hasStructuredExtras = Boolean(
    (p.capability_contract && p.capability_contract.evidence)
    || p.services !== undefined
    || p.unproxied_model_servers !== undefined
  );
  const extra = hasStructuredExtras
    ? {
      ...(p.extra || {}),
      ...(p.capability_contract && p.capability_contract.evidence
        ? { capability_evidence: p.capability_contract.evidence }
        : {}),
      ...(p.services !== undefined ? { services: p.services } : {}),
      ...(p.unproxied_model_servers !== undefined
        ? { unproxied_model_servers: p.unproxied_model_servers }
        : {}),
    }
    : p.extra;
  const managedMembership = Array.isArray(opts.configuredHostnames);
  const aliases = opts.aliases && typeof opts.aliases === 'object' ? opts.aliases : {};
  const canonical = canonicalHost(p.hostname, aliases);
  const configured = managedMembership && opts.configuredHostnames
    .map((hostname) => canonicalHost(hostname, aliases))
    .includes(canonical);
  const membershipState = managedMembership
    ? (configured && p.hostname === canonical ? 'configured' : 'retired')
    : null;
  const aliasOf = managedMembership && configured && p.hostname !== canonical ? canonical : null;
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO fleet_metrics
        (timestamp, hostname, cpu_pct, ram_total_mb, ram_used_mb, ram_used_pct,
         uptime_s, load_1, load_5, load_15, temp_cpu_c, temp_gpu_c, disk, extra, received_at, agent_version)
      VALUES (@timestamp,@hostname,@cpu_pct,@ram_total_mb,@ram_used_mb,@ram_used_pct,
         @uptime_s,@load_1,@load_5,@load_15,@temp_cpu_c,@temp_gpu_c,@disk,@extra,@received_at,@agent_version)
    `).run({
      timestamp: ts,
      hostname: p.hostname,
      cpu_pct: p.cpu_pct ?? null,
      ram_total_mb: p.ram_total_mb ?? null,
      ram_used_mb: p.ram_used_mb ?? null,
      ram_used_pct: p.ram_used_pct ?? null,
      uptime_s: p.uptime_s ?? null,
      load_1: p.load_1 ?? null,
      load_5: p.load_5 ?? null,
      load_15: p.load_15 ?? null,
      temp_cpu_c: p.temp_cpu_c ?? null,
      temp_gpu_c: p.temp_gpu_c ?? null,
      disk: p.disk ? JSON.stringify(p.disk) : null,
      extra: extra ? JSON.stringify(extra) : null,
      received_at: receivedAt,
      agent_version: p.agent_version ?? null,
    });

    db.prepare(`
      INSERT INTO fleet_hosts (hostname, label, os, platform, ip, first_seen, last_seen, agent_version)
      VALUES (@hostname, @hostname, @os, @platform, @ip, @ts, @ts, @agent_version)
      ON CONFLICT(hostname) DO UPDATE SET
        os = excluded.os,
        platform = excluded.platform,
        ip = COALESCE(excluded.ip, fleet_hosts.ip),
        agent_version = excluded.agent_version,
        last_seen = excluded.last_seen,
        first_seen = COALESCE(fleet_hosts.first_seen, excluded.first_seen)
    `).run({
      hostname: p.hostname,
      os: p.os ?? null,
      platform: p.platform ?? null,
      ip: p.ip ?? null,
      ts: receivedAt,
      agent_version: p.agent_version ?? null,
    });

    // HTTP ingestion is managed by the running config. A newly observed
    // hostname outside that config is history immediately, not a new fleet
    // member. Direct/unit callers without configuredHostnames retain the
    // legacy `observed` default until they perform an explicit reconciliation.
    if (managedMembership) {
      db.prepare(`
        UPDATE fleet_hosts
        SET membership_state = ?,
            alias_of = ?,
            retired_at = CASE WHEN ? = 'configured' THEN NULL ELSE COALESCE(retired_at, ?) END
        WHERE hostname = ?
      `).run(membershipState, aliasOf, membershipState, receivedAt, p.hostname);
    }

    // Fan scalars into the generic metrics table (for /api/metrics charts).
    const rows = [];
    const metricHost = managedMembership ? canonical : p.hostname;
    const add = (metric, value, unit) => {
      if (value != null && Number.isFinite(value)) rows.push({ timestamp: ts, host: metricHost, metric, value, unit });
    };
    add('cpu_pct', p.cpu_pct, 'percent');
    add('ram_used_pct', p.ram_used_pct, 'percent');
    add('temp_cpu_c', p.temp_cpu_c, 'celsius');
    add('load_1', p.load_1, 'load');
    add('uptime_s', p.uptime_s, 'seconds');
    if (rows.length) insertMetrics(db, rows);
  });
  tx();
}

function getFleetHosts(db) {
  return db.prepare('SELECT * FROM fleet_hosts ORDER BY hostname').all();
}

const METRIC_HOST_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Closed allowlist for the /api/metrics/:host/:metric endpoint: the two
 * SSH-collected hosts, plus any fleet host that has actually pushed
 * telemetry (fleet_hosts). Never charts an arbitrary/unknown host — this
 * bounds the query surface to hosts the DB actually knows about.
 */
function isValidMetricHost(db, host) {
  if (typeof host !== 'string' || !METRIC_HOST_PATTERN.test(host)) return false;
  if (host === 'control-node' || host === 'nas') return true;
  return getFleetHosts(db).some((h) => h.hostname === host);
}

function fleetHostNames(db, hostname) {
  const aliasRows = db.prepare(
    'SELECT hostname FROM fleet_hosts WHERE hostname = ? OR alias_of = ?'
  ).all(hostname, hostname);
  const names = new Set([hostname]);
  for (const row of aliasRows) {
    if (row && row.hostname) names.add(row.hostname);
  }
  return [...names];
}

function getLatestFleetMetric(db, hostname) {
  // Order by server-stamped received_at (not the agent-supplied timestamp) so a
  // clock-skewed agent can't pin the "latest" displayed values; id breaks ties.
  // Resolving aliases from fleet_hosts (tiny table) first lets SQLite seek
  // idx_fleet_metrics_host_received directly instead of full-scanning fleet_metrics.
  const names = fleetHostNames(db, hostname);
  if (names.length === 1) {
    return db.prepare(
      `SELECT * FROM fleet_metrics
       WHERE hostname = ?
       ORDER BY received_at DESC, id DESC LIMIT 1`
    ).get(names[0]);
  }
  const placeholders = names.map(() => '?').join(', ');
  return db.prepare(
    `SELECT * FROM fleet_metrics
     WHERE hostname IN (${placeholders})
     ORDER BY received_at DESC, id DESC LIMIT 1`
  ).get(...names);
}

/** Recent series of one numeric column, oldest→newest, for sparklines. */
function getFleetMetricSeries(db, hostname, column, limit = 30) {
  if (!FLEET_SERIES_COLS.has(column)) throw new Error(`invalid fleet series column: ${column}`);
  const names = fleetHostNames(db, hostname);
  let rows;
  if (names.length === 1) {
    rows = db.prepare(
      `SELECT ${column} AS v
       FROM fleet_metrics
       WHERE hostname = ? AND ${column} IS NOT NULL
       ORDER BY received_at DESC, id DESC LIMIT ?`
    ).all(names[0], limit);
  } else {
    const placeholders = names.map(() => '?').join(', ');
    rows = db.prepare(
      `SELECT ${column} AS v
       FROM fleet_metrics
       WHERE hostname IN (${placeholders}) AND ${column} IS NOT NULL
       ORDER BY received_at DESC, id DESC LIMIT ?`
    ).all(...names, limit);
  }
  return rows.map((r) => r.v).reverse();
}

/** Delete raw fleet_metrics older than the given ISO cutoff. Returns row count. */
function pruneFleetMetrics(db, olderThanIso) {
  return db.prepare('DELETE FROM fleet_metrics WHERE received_at < ?').run(olderThanIso).changes;
}

// --- Service contract snapshots (discovery poller writes; pages read) ---

/**
 * Upsert the latest descriptor snapshot for one service.
 * snap: { service, kind, status, descriptor(object|null), fetchedAt, reachable,
 *         schemaVersion, source, error }
 */
/**
 * Strip empty scaffolding from a descriptor before it is persisted.
 *
 * Every stored descriptor on the live instance carried `"metrics":[],"panels":[]`
 * — zero information, repeated once per service, inside a blob an operator
 * sometimes has to read by hand. `serviceView` already defaults an absent array
 * to [], so dropping them changes nothing except the noise.
 *
 * Required identity fields (`service`, `kind`, `status`) are never dropped, even
 * when null: their absence is itself meaningful.
 */
const DESCRIPTOR_REQUIRED = new Set(['service', 'kind', 'status', '_schema']);

function compactDescriptor(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return d;
  const out = {};
  for (const [k, v] of Object.entries(d)) {
    if (DESCRIPTOR_REQUIRED.has(k)) { out[k] = v; continue; }
    if (v == null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

function upsertServiceSnapshot(db, snap) {
  db.prepare(`
    INSERT INTO service_snapshots
      (service, kind, status, descriptor, fetched_at, reachable, schema_version, source, error)
    VALUES (@service, @kind, @status, @descriptor, @fetched_at, @reachable, @schema_version, @source, @error)
    ON CONFLICT(service) DO UPDATE SET
      kind = excluded.kind,
      status = excluded.status,
      descriptor = excluded.descriptor,
      fetched_at = excluded.fetched_at,
      reachable = excluded.reachable,
      schema_version = excluded.schema_version,
      source = excluded.source,
      error = excluded.error
  `).run({
    service: snap.service,
    kind: snap.kind ?? null,
    status: snap.status ?? null,
    descriptor: snap.descriptor ? JSON.stringify(compactDescriptor(snap.descriptor)) : null,
    fetched_at: snap.fetchedAt ?? null,
    reachable: snap.reachable ? 1 : 0,
    schema_version: snap.schemaVersion ?? null,
    source: snap.source ?? null,
    error: snap.error ?? null,
  });
}

function hydrateSnapshot(row) {
  if (!row) return row;
  let descriptor = null;
  try { descriptor = row.descriptor ? JSON.parse(row.descriptor) : null; } catch { /* keep null */ }
  // Expose fetchedAt (camelCase) alongside the raw fetched_at column so the
  // renderer's formatAge(v.fetchedAt) reports a real age instead of "never".
  return { ...row, descriptor, fetchedAt: row.fetched_at };
}

function getServiceSnapshots(db) {
  return db.prepare('SELECT * FROM service_snapshots ORDER BY service').all().map(hydrateSnapshot);
}

function getServiceSnapshot(db, service) {
  return hydrateSnapshot(db.prepare('SELECT * FROM service_snapshots WHERE service = ?').get(service));
}

/**
 * Latest systemd-timer run state for a service (#97), read from the timer_*
 * metrics that drift.js persists (`timer_last_result_<name>` value 1=ok/0=fail
 * with metadata 'ok'|'exit N'; `timer_last_run_<name>` / `timer_next_run_<name>`
 * metadata = ISO timestamp). Returns null when the service has no timer metrics.
 */
function getLatestTimerRun(db, service) {
  const latest = (prefix) => db.prepare(
    'SELECT value, metadata, timestamp FROM metrics WHERE metric = ? ORDER BY timestamp DESC, id DESC LIMIT 1',
  ).get(`${prefix}_${service}`);
  const result = latest('timer_last_result');
  const run = latest('timer_last_run');
  const next = latest('timer_next_run');
  if (!result && !run && !next) return null;
  // Metadata is JSON-encoded by insertMetrics (a plain string becomes "\"x\"").
  const meta = (r) => {
    if (!r || r.metadata == null) return null;
    try { return JSON.parse(r.metadata); } catch { return r.metadata; }
  };
  return {
    exitOk: result ? result.value === 1 : null,
    lastResult: meta(result),
    lastRun: meta(run),
    nextRun: meta(next),
    collectedAt: (result || run || next || {}).timestamp || null,
  };
}

/**
 * Reconcile snapshots to the current service set (#93): delete rows whose
 * `service` is not in `keepNames`. Returns the number of rows removed.
 *
 * Guard: an empty keep list (after filtering out non-string/empty entries) is a
 * no-op — a transient config-load failure must never wipe the whole dashboard.
 */
function pruneServiceSnapshots(db, keepNames) {
  const keep = Array.isArray(keepNames)
    ? keepNames.filter((n) => typeof n === 'string' && n.length > 0)
    : [];
  if (keep.length === 0) return 0;
  const placeholders = keep.map(() => '?').join(', ');
  const info = db.prepare(
    `DELETE FROM service_snapshots WHERE service NOT IN (${placeholders})`,
  ).run(...keep);
  return info.changes;
}

// --- Typed panels (generic push ingest, #57) ---

// Retired pushed panels keep their stored rows untouched for rollback but are
// excluded from every public read/count path and never revived by a push.
// Exact identity matching preserves every other panel of the same service.
const RETIRED_PUSHED_PANELS = Object.freeze([
  // Deployment prose, not live telemetry.
  Object.freeze({ service: 'brokkr', panel: 'm5-memlimits' }),
  // Shared by every fleet node, so the last push hid the others; nodes now
  // publish link-health-<node>.
  Object.freeze({ service: 'brokkr', panel: 'link-health' }),
]);

function isRetiredPushedPanel(service, panel) {
  return RETIRED_PUSHED_PANELS.some((retired) => retired.service === service && retired.panel === panel);
}

const VISIBLE_PANEL_SQL = `NOT (${RETIRED_PUSHED_PANELS.map(() => '(service = ? AND panel = ?)').join(' OR ')})`;
const visiblePanelParams = () => RETIRED_PUSHED_PANELS.flatMap(({ service, panel }) => [service, panel]);

/**
 * Upsert one typed panel by (service, panel). `data` is the kind-specific
 * payload object (serialized to JSON). Latest push wins.
 * row: { service, panel, kind, label, unit, data(object), updated_at? }
 */
function upsertPanel(db, row) {
  db.prepare(`
    INSERT OR REPLACE INTO panels (service, panel, kind, label, unit, data, updated_at)
    VALUES (@service, @panel, @kind, @label, @unit, @data, @updated_at)
  `).run({
    service: row.service,
    panel: row.panel,
    kind: row.kind,
    label: row.label ?? null,
    unit: row.unit ?? null,
    data: row.data != null ? JSON.stringify(row.data) : null,
    updated_at: row.updated_at != null ? row.updated_at : Date.now(),
  });
}

function hydratePanel(row) {
  if (!row) return row;
  let data = null;
  try { data = row.data ? JSON.parse(row.data) : null; } catch { /* keep null */ }
  return { ...row, data };
}

/** All pushed panels for one service, ordered by panel id, with `data` parsed. */
function getPanelsForService(db, service) {
  return db.prepare(`SELECT * FROM panels WHERE service = ? AND ${VISIBLE_PANEL_SQL} ORDER BY panel`)
    .all(service, ...visiblePanelParams()).map(hydratePanel);
}

/** Count of distinct pushed panels for one service (per-service cap input). */
function countPanelsForService(db, service) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM panels WHERE service = ? AND ${VISIBLE_PANEL_SQL}`)
    .get(service, ...visiblePanelParams());
  return row ? row.n : 0;
}

/** Total panel row count across all services (global cap input). */
function countPanels(db) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM panels WHERE ${VISIBLE_PANEL_SQL}`)
    .get(...visiblePanelParams());
  return row ? row.n : 0;
}

/** Count of distinct service ids in the panels table (global cap input). */
function countPanelServices(db) {
  const row = db.prepare(`SELECT COUNT(DISTINCT service) AS n FROM panels WHERE ${VISIBLE_PANEL_SQL}`)
    .get(...visiblePanelParams());
  return row ? row.n : 0;
}

/** Distinct pushed-panel services with panel count + latest push time (#102). */
function listPanelServices(db) {
  return db.prepare(
    `SELECT service, COUNT(*) AS panels, MAX(updated_at) AS updated_at
     FROM panels WHERE ${VISIBLE_PANEL_SQL} GROUP BY service ORDER BY service`,
  ).all(...visiblePanelParams());
}

/** All pushed panels, summary columns only (no data payload) — read-back listing (#102). */
function listPanels(db) {
  return db.prepare(
    `SELECT service, panel, kind, label, unit, updated_at
     FROM panels WHERE ${VISIBLE_PANEL_SQL} ORDER BY service, panel`,
  ).all(...visiblePanelParams());
}

function upsertMaintenanceExecutionResult(db, result, receivedAt = new Date().toISOString()) {
  const sourceId = result.source.source_id;
  const body = JSON.stringify(result);
  return db.transaction(() => {
    const previous = db.prepare('SELECT execution_epoch, result, state FROM maintenance_execution_results WHERE source_id = ?').get(sourceId);
    if (previous) {
      if (previous.execution_epoch > result.execution_epoch) return { ok: false, code: 'older_epoch' };
      if (previous.execution_epoch === result.execution_epoch) {
        let previousDigest = null;
        try { previousDigest = JSON.parse(previous.result).result_digest; } catch { /* malformed is never a replay */ }
        if (previous.state === 'valid' && previousDigest === result.result_digest) return { ok: true, replay: true };
        return { ok: false, code: 'epoch_conflict' };
      }
    }
    db.prepare(`INSERT INTO maintenance_execution_results (source_id, valid_until, received_at, result, execution_epoch, state, schema_version)
      VALUES (?, ?, ?, ?, ?, 'valid', 'v1')
      ON CONFLICT(source_id) DO UPDATE SET valid_until = excluded.valid_until, received_at = excluded.received_at,
        result = excluded.result, execution_epoch = excluded.execution_epoch, state = 'valid', schema_version = 'v1'`).run(sourceId, result.freshness.valid_until, receivedAt, body, result.execution_epoch);
    return { ok: true, replay: false };
  })();
}
function markUnsupportedMaintenanceExecutionResult(db, sourceId, schemaVersion, receivedAt = new Date().toISOString()) {
  if (sourceId !== 'brokkr-maintenance') return { ok: false, code: 'source' };
  const safeVersion = typeof schemaVersion === 'string' && /^v[0-9]{1,3}$/.test(schemaVersion)
    ? schemaVersion : 'unknown';
  const previous = db.prepare('SELECT execution_epoch FROM maintenance_execution_results WHERE source_id = ?').get(sourceId);
  const floor = previous && Number.isSafeInteger(previous.execution_epoch) ? previous.execution_epoch : null;
  db.prepare(`INSERT INTO maintenance_execution_results (source_id, valid_until, received_at, result, execution_epoch, state, schema_version)
    VALUES (?, '', ?, ?, NULL, 'unsupported', ?)
    ON CONFLICT(source_id) DO UPDATE SET valid_until = '', received_at = excluded.received_at, result = excluded.result,
      execution_epoch = ?, state = 'unsupported', schema_version = excluded.schema_version`).run(sourceId, receivedAt, JSON.stringify({ state: 'unsupported', schema_version: safeVersion }), safeVersion, floor);
  return { ok: true };
}
function getMaintenanceExecutionResult(db, sourceId = 'brokkr-maintenance') {
  const row = db.prepare('SELECT * FROM maintenance_execution_results WHERE source_id = ?').get(sourceId);
  if (!row) return { state: 'missing' };
  if (row.state === 'unsupported') return { ...row, state: 'unsupported' };
  try { return { ...row, state: 'valid', result: JSON.parse(row.result) }; } catch { return { ...row, state: 'malformed' }; }
}

function upsertSystemdSupervisionAudit(db, audit, receivedAt = new Date().toISOString()) {
  const sourceId = 'brokkr-systemd-supervision';
  const body = canonicalJson(audit);
  return db.transaction(() => {
    const previous = db.prepare(
      'SELECT observed_at, audit FROM systemd_supervision_audits WHERE source_id = ?',
    ).get(sourceId);
    if (previous) {
      if (previous.observed_at > audit.observed_at) return { ok: false, code: 'older_observation' };
      if (previous.observed_at === audit.observed_at) {
        if (canonicalJson(JSON.parse(previous.audit)) === body) return { ok: true, replay: true };
        return { ok: false, code: 'observation_conflict' };
      }
    }
    db.prepare(`
      INSERT INTO systemd_supervision_audits
        (source_id, observed_at, received_at, audit, schema_version)
      VALUES (?, ?, ?, ?, 'v1')
      ON CONFLICT(source_id) DO UPDATE SET
        observed_at = excluded.observed_at,
        received_at = excluded.received_at,
        audit = excluded.audit,
        schema_version = 'v1'
    `).run(sourceId, audit.observed_at, receivedAt, body);
    return { ok: true, replay: false };
  })();
}

function getSystemdSupervisionAudit(db) {
  const row = db.prepare(
    "SELECT * FROM systemd_supervision_audits WHERE source_id = 'brokkr-systemd-supervision'",
  ).get();
  if (!row) return { state: 'missing' };
  try { return { ...row, state: 'valid', audit: JSON.parse(row.audit) }; }
  catch { return { ...row, state: 'malformed', audit: null }; }
}

// A five-minute producer cadence yields about 52,000 rows in six months. The
// count cap is a secondary safety bound; daily maintenance enforces the actual
// six-month trace/operational-telemetry retention policy by received_at.
const SYNTHETIC_HISTORY_LIMIT = 60000;

function insertSyntheticJourney(db, journey, receivedAt = new Date().toISOString()) {
  const payload = canonicalJson(journey);
  return db.transaction(() => {
    const previous = db.prepare(`
      SELECT payload FROM synthetic_journeys
      WHERE journey_id = ? AND attempt_id = ?
    `).get(journey.journey_id, journey.attempt_id);
    if (previous) {
      if (canonicalJson(JSON.parse(previous.payload)) === payload) return { ok: true, replay: true };
      return { ok: false, replay: false, code: 'attempt_conflict' };
    }
    db.prepare(`
      INSERT INTO synthetic_journeys
        (journey_id, attempt_id, producer, observed_at, received_at,
         outcome, runner_outcome, latency_ms, payload)
      VALUES (@journeyId, @attemptId, @producer, @observedAt, @receivedAt,
              @outcome, @runnerOutcome, @latencyMs, @payload)
    `).run({
      journeyId: journey.journey_id, attemptId: journey.attempt_id,
      producer: journey.producer,
      // Normalize optional millisecond spelling before lexical SQLite ordering.
      observedAt: new Date(Date.parse(journey.observed_at)).toISOString(),
      receivedAt,
      outcome: journey.outcome, runnerOutcome: journey.runner_outcome,
      latencyMs: journey.latency_ms, payload,
    });
    db.prepare(`
      DELETE FROM synthetic_journeys
      WHERE journey_id = ? AND attempt_id NOT IN (
        SELECT attempt_id FROM synthetic_journeys
        WHERE journey_id = ?
        ORDER BY observed_at DESC, attempt_id DESC LIMIT ?
      )
    `).run(journey.journey_id, journey.journey_id, SYNTHETIC_HISTORY_LIMIT);
    return { ok: true, replay: false };
  })();
}

function hydrateSyntheticJourney(row) {
  if (!row || typeof row.payload !== 'string') return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}

function getSyntheticJourneyHistory(db, journeyId, limit = 288) {
  const bounded = Math.max(1, Math.min(SYNTHETIC_HISTORY_LIMIT, Number.isSafeInteger(limit) ? limit : 288));
  return db.prepare(`
    SELECT payload FROM synthetic_journeys
    WHERE journey_id = ?
    ORDER BY observed_at DESC, attempt_id DESC LIMIT ?
  `).all(journeyId, bounded).map(hydrateSyntheticJourney).filter(Boolean);
}

/** Wall-clock time Heimdall last accepted a report for this journey, or null. */
function getLastSyntheticJourneyReceivedAt(db, journeyId) {
  const row = db.prepare('SELECT MAX(received_at) AS at FROM synthetic_journeys WHERE journey_id = ?').get(journeyId);
  return row && row.at ? row.at : null;
}

function getLatestSyntheticJourneys(db) {
  return db.prepare(`
    SELECT current.payload
    FROM synthetic_journeys AS current
    WHERE NOT EXISTS (
      SELECT 1 FROM synthetic_journeys AS newer
      WHERE newer.journey_id = current.journey_id
        AND (newer.observed_at > current.observed_at
          OR (newer.observed_at = current.observed_at AND newer.attempt_id > current.attempt_id))
    )
    ORDER BY current.journey_id
  `).all().map(hydrateSyntheticJourney).filter(Boolean);
}

function getSyntheticJourneysInWindow(db, fromIso, toIso, limit = 2000, traceId = null) {
  const bounded = Math.max(1, Math.min(10000, Number.isSafeInteger(limit) ? limit : 2000));
  const trace = typeof traceId === 'string' && /^[a-f0-9]{32}$/.test(traceId)
    ? traceId : null;
  if (traceId != null && !trace) return [];
  const traceClause = trace
    ? "AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.trace_id') = ? ELSE 0 END"
    : '';
  const params = [fromIso, toIso];
  if (trace) params.push(trace);
  params.push(bounded);
  return db.prepare(`
    SELECT payload, received_at FROM synthetic_journeys
    WHERE observed_at >= ? AND observed_at <= ?
      ${traceClause}
    ORDER BY observed_at DESC, attempt_id DESC LIMIT ?
  `).all(...params).map((row) => {
    const outcome = hydrateSyntheticJourney(row);
    return outcome ? { outcome, collected_at: row.received_at } : null;
  }).filter(Boolean);
}

function pruneSyntheticJourneys(db, beforeIso) {
  return db.prepare('DELETE FROM synthetic_journeys WHERE received_at < ?')
    .run(beforeIso).changes;
}

module.exports = {
  openDatabase,
  upsertPanel,
  getPanelsForService,
  countPanelsForService,
  countPanels,
  countPanelServices,
  listPanelServices,
  listPanels,
  upsertMaintenanceExecutionResult,
  markUnsupportedMaintenanceExecutionResult,
  getMaintenanceExecutionResult,
  upsertSystemdSupervisionAudit,
  getSystemdSupervisionAudit,
  insertSyntheticJourney,
  getSyntheticJourneyHistory,
  getLatestSyntheticJourneys,
  getLastSyntheticJourneyReceivedAt,
  getSyntheticJourneysInWindow,
  pruneSyntheticJourneys,
  isRetiredPushedPanel,
  insertMetric,
  insertMetrics,
  getLatestMetrics,
  getMetricHistory,
  getMetricHistoryWithRollup,
  insertEvent,
  getRecentEvents,
  searchEvents,
  getActiveAlerts,
  getUnacknowledgedAlerts,
  createAlert,
  resolveAlert,
  resolveAlertByDedupKey,
  acknowledgeAlert,
  resolveAlertById,
  getPendingCriticalAlertNotifications,
  getAlertDeliveryTrouble,
  REMINDER_INTERVAL_MS,
  markCriticalAlertNotificationSent,
  markCriticalAlertNotificationFailed,
  insertServiceVersion,
  getLatestServiceVersions,
  getDriftHistory,
  getLastCollectionTime,
  saveProcessSnapshot,
  getProcessSnapshot,
  upsertFleetHostConfig,
  reconcileFleetHostConfig,
  normAlwaysOn,
  recordFleetPush,
  getFleetHosts,
  isValidMetricHost,
  getLatestFleetMetric,
  getFleetMetricSeries,
  pruneFleetMetrics,
  upsertServiceSnapshot,
  getServiceSnapshots,
  getServiceSnapshot,
  pruneServiceSnapshots,
  getLatestTimerRun,
  compactDescriptor,
};
