'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { openDatabase } = require('../src/db');
const { STATES, getState, getStaleLevel, recordState, ensureNASStateTable } = require('../src/nas-state');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
  return openDatabase(path.join(dir, 'test.db'));
}

describe('STATES', () => {
  it('defines expected states', () => {
    assert.strictEqual(STATES.UNKNOWN, 'unknown');
    assert.strictEqual(STATES.HEALTHY, 'healthy');
    assert.strictEqual(STATES.UNREACHABLE, 'unreachable');
    assert.strictEqual(STATES.SSH_BROKEN, 'ssh_broken');
    assert.strictEqual(STATES.DEGRADED, 'degraded');
  });
});

describe('getStaleLevel', () => {
  it('returns "red" for null lastSuccess', () => {
    assert.strictEqual(getStaleLevel(null), 'red');
  });

  it('returns "red" for >1h ago', () => {
    const old = new Date(Date.now() - 2 * 3600000).toISOString();
    assert.strictEqual(getStaleLevel(old), 'red');
  });

  it('returns "amber" for >15m but <1h', () => {
    const ts = new Date(Date.now() - 30 * 60000).toISOString();
    assert.strictEqual(getStaleLevel(ts), 'amber');
  });

  it('returns null for fresh (<15m)', () => {
    const ts = new Date(Date.now() - 5 * 60000).toISOString();
    assert.strictEqual(getStaleLevel(ts), null);
  });
});

describe('NAS state machine', () => {
  let db;
  beforeEach(() => { db = tmpDb(); });

  it('default state is unknown until the SSH collector proves it healthy', () => {
    const state = getState(db);
    assert.strictEqual(state.state, 'unknown');
    db.close();
  });

  it('recordState transitions to unreachable', () => {
    recordState(db, STATES.UNREACHABLE, 'ping timeout');
    const state = getState(db);
    assert.strictEqual(state.state, 'unreachable');
    assert.strictEqual(state.detail, 'ping timeout');
    db.close();
  });

  it('recordState healthy updates last_success', () => {
    recordState(db, STATES.HEALTHY, null);
    const state = getState(db);
    assert.strictEqual(state.state, 'healthy');
    assert.ok(state.lastSuccess);
    db.close();
  });

  it('recordState non-healthy does NOT update last_success', () => {
    recordState(db, STATES.HEALTHY, null);
    const before = getState(db).lastSuccess;

    recordState(db, STATES.SSH_BROKEN, 'connection refused');
    const after = getState(db);
    assert.strictEqual(after.state, 'ssh_broken');
    assert.strictEqual(after.lastSuccess, before); // unchanged
    db.close();
  });

  it('stale level reflects last_success age', () => {
    // Set last_success to 2 hours ago by direct DB update
    ensureNASStateTable(db);
    const old = new Date(Date.now() - 2 * 3600000).toISOString();
    db.prepare('UPDATE nas_state SET last_success = ? WHERE id = 1').run(old);

    const state = getState(db);
    assert.strictEqual(state.stale, 'red');
    db.close();
  });
});

describe('syncNasAlert (HEIM-117)', () => {
  const { syncNasAlert, NAS_ALERT_TITLE } = require('../src/nas-state');
  const { getActiveAlerts, getPendingCriticalAlertNotifications } = require('../src/db');

  it('raises a dedicated critical alert when the NAS is unreachable', () => {
    const db = tmpDb();
    syncNasAlert(db, STATES.UNREACHABLE, 'ping failed');
    const alerts = getActiveAlerts(db).filter((a) => a.title === NAS_ALERT_TITLE);
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].severity, 'critical');
    assert.strictEqual(alerts[0].host, 'nas');
    assert.strictEqual(getPendingCriticalAlertNotifications(db, new Date().toISOString()).length, 1);
    db.close();
  });

  it('raises it for ssh_broken and keeps one row across repeated cycles', () => {
    const db = tmpDb();
    syncNasAlert(db, STATES.SSH_BROKEN, 'timeout');
    syncNasAlert(db, STATES.UNREACHABLE, 'ping failed');
    assert.strictEqual(getActiveAlerts(db).filter((a) => a.title === NAS_ALERT_TITLE).length, 1);
    db.close();
  });

  it('resolves the alert when the NAS is healthy again', () => {
    const db = tmpDb();
    syncNasAlert(db, STATES.UNREACHABLE, 'ping failed');
    syncNasAlert(db, STATES.HEALTHY);
    assert.strictEqual(getActiveAlerts(db).filter((a) => a.title === NAS_ALERT_TITLE).length, 0);
    db.close();
  });

  it('resolves the alert when degraded (host answers, some probes fail)', () => {
    const db = tmpDb();
    syncNasAlert(db, STATES.UNREACHABLE, 'ping failed');
    syncNasAlert(db, STATES.DEGRADED, 'x');
    assert.strictEqual(getActiveAlerts(db).filter((a) => a.title === NAS_ALERT_TITLE).length, 0);
    db.close();
  });
});

describe('syncNasAlert follow-ups (HEIM-117)', () => {
  const { syncNasAlert, NAS_ALERT_TITLE } = require('../src/nas-state');
  const { getActiveAlerts, createAlert } = require('../src/db');
  const { reapStaleAlerts } = require('../src/alert-reaper');

  it('raises the alert when SSH works but every probe failed (noData)', () => {
    const db = tmpDb();
    syncNasAlert(db, STATES.DEGRADED, 'All probes failed', { noData: true });
    const a = getActiveAlerts(db).find((x) => x.title === NAS_ALERT_TITLE);
    assert.ok(a);
    assert.match(a.detail, /no probe returned data/);
    db.close();
  });

  it('keeps open backup alerts alive past the reaper window while the NAS is down', () => {
    const db = tmpDb();
    createAlert(db, 'nas', 'backup', 'critical', 'Backup stale: Munin DB', 'old');
    const old = new Date(Date.now() - 8 * 3600000).toISOString();
    db.prepare('UPDATE alerts SET last_observed_at = ?, created_at = ?').run(old, old);
    syncNasAlert(db, STATES.UNREACHABLE);
    reapStaleAlerts(db);
    const titles = getActiveAlerts(db).map((x) => x.title);
    assert.ok(titles.includes('Backup stale: Munin DB'));
    assert.ok(titles.includes(NAS_ALERT_TITLE));
    db.close();
  });

  it('does not touch backup alerts of other hosts', () => {
    const db = tmpDb();
    createAlert(db, 'control-node', 'backup', 'critical', 'Other', 'x');
    const old = new Date(Date.now() - 8 * 3600000).toISOString();
    db.prepare('UPDATE alerts SET last_observed_at = ?, created_at = ?').run(old, old);
    syncNasAlert(db, STATES.UNREACHABLE);
    reapStaleAlerts(db);
    assert.ok(!getActiveAlerts(db).some((x) => x.title === 'Other'));
    db.close();
  });
});

describe('collectNasMetrics post-SSH isolation (HEIM-117)', () => {
  const { collectNasMetrics } = require('../src/collector');

  const healthyParsed = {
    uptime: { value: 1234, unit: 'seconds' },
    cpu_temp: { value: 42, unit: 'C' },
    tm_last_backup: { value: 1700000000, unit: 'epoch' },
  };

  function makeDeps(overrides = {}) {
    return {
      ping: () => true,
      collectRemoteViaSSH: () => 'raw-ssh-output',
      parseSSHOutput: () => healthyParsed,
      classifyRemoteProbePayload: () => ({ status: 'success', observedAt: 1000 }),
      log: () => {},
      logError: () => {},
      checkThresholds: () => {},
      checkTempRateOfChange: () => {},
      detectReboot: () => {},
      checkBackupStaleness: () => {},
      nowMs: () => 1000,
      ...overrides,
    };
  }

  it('does not overwrite healthy probe, state, or lastError when threshold checks throw', () => {
    const db = tmpDb();
    const probes = [];
    const errors = [];
    const syncCalls = [];
    const loggedErrors = [];
    try {
      collectNasMetrics(db, {
        timestamp: '2026-12-29T12:00:00.000Z',
        backupDefinitions: {},
        recordProbe: (name, evidence) => probes.push({ name, ...evidence }),
        setLastError: (msg) => errors.push(msg),
        nasIp: '192.0.2.20',
        sshKey: '/dev/null',
        deps: makeDeps({
          syncNasAlert: (_db, state, detail) => syncCalls.push({ state, detail }),
          checkThresholds: () => { throw new Error('threshold boom'); },
          logError: (...args) => loggedErrors.push(args.join(' ')),
        }),
      });
      assert.strictEqual(probes.length, 1);
      assert.strictEqual(probes[0].status, 'success');
      assert.strictEqual(getState(db).state, STATES.HEALTHY);
      assert.deepStrictEqual(errors, []);
      assert.deepStrictEqual(syncCalls, [{ state: STATES.HEALTHY, detail: undefined }]);
      assert.ok(loggedErrors.some((line) => line.includes('threshold boom')));
    } finally {
      db.close();
    }
  });

  it('does not overwrite healthy probe, state, or lastError when backup staleness checks throw', () => {
    const db = tmpDb();
    const probes = [];
    const errors = [];
    const loggedErrors = [];
    try {
      collectNasMetrics(db, {
        timestamp: '2026-12-29T12:00:00.000Z',
        backupDefinitions: {},
        recordProbe: (name, evidence) => probes.push({ name, ...evidence }),
        setLastError: (msg) => errors.push(msg),
        nasIp: '192.0.2.20',
        sshKey: '/dev/null',
        deps: makeDeps({
          checkBackupStaleness: () => { throw new Error('backup boom'); },
          logError: (...args) => loggedErrors.push(args.join(' ')),
        }),
      });
      assert.strictEqual(probes.length, 1);
      assert.strictEqual(probes[0].status, 'success');
      assert.strictEqual(getState(db).state, STATES.HEALTHY);
      assert.deepStrictEqual(errors, []);
      assert.ok(loggedErrors.some((line) => line.includes('backup boom')));
    } finally {
      db.close();
    }
  });

  it('records SSH_BROKEN and alerts when collectRemoteViaSSH throws', () => {
    const db = tmpDb();
    const probes = [];
    const errors = [];
    const syncCalls = [];
    try {
      collectNasMetrics(db, {
        timestamp: '2026-12-29T12:00:00.000Z',
        backupDefinitions: {},
        recordProbe: (name, evidence) => probes.push({ name, ...evidence }),
        setLastError: (msg) => errors.push(msg),
        nasIp: '192.0.2.20',
        sshKey: '/dev/null',
        deps: makeDeps({
          collectRemoteViaSSH: () => { throw new Error('ssh timeout'); },
          syncNasAlert: (_db, state, detail) => syncCalls.push({ state, detail }),
        }),
      });
      assert.strictEqual(probes.length, 1);
      assert.strictEqual(probes[0].status, 'failure');
      assert.strictEqual(getState(db).state, STATES.SSH_BROKEN);
      assert.deepStrictEqual(errors, ['nas: ssh timeout']);
      assert.deepStrictEqual(syncCalls, [{ state: STATES.SSH_BROKEN, detail: 'ssh timeout' }]);
    } finally {
      db.close();
    }
  });
});
