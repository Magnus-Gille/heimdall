'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDatabase, getActiveAlerts } = require('../src/db');
const { evaluateOomKillAlerts, detectOomIncrease, parseOomSample } = require('../src/fleet/oom-alerts');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-oom-'));
  return openDatabase(path.join(dir, 'test.db'));
}

function insertFleetRow(db, { hostname = 'm5', receivedAt, uptime_s = 1000, extra }) {
  const extraVal = extra === undefined
    ? null
    : (typeof extra === 'string' ? extra : JSON.stringify(extra));
  db.prepare(`
    INSERT INTO fleet_metrics (timestamp, hostname, uptime_s, extra, received_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(receivedAt, hostname, uptime_s, extraVal, receivedAt);
}

describe('OOM-kill increase alerts (HEIM-81)', () => {
  it('fires a warning alert when oom_kill_count increases 0 -> 1 without reboot', () => {
    const db = tmpDb();
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 1000, extra: { oom_kill_count: 0 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: { oom_kill_count: 1 } });

    const res = evaluateOomKillAlerts(db);
    assert.equal(res.checked, 1);
    assert.equal(res.fired.length, 1);
    assert.equal(res.fired[0].hostname, 'm5');
    assert.equal(res.fired[0].delta, 1);
    assert.equal(res.fired[0].latestCount, 1);

    const active = getActiveAlerts(db);
    assert.equal(active.length, 1);
    assert.equal(active[0].host, 'm5');
    assert.equal(active[0].category, 'memory');
    assert.equal(active[0].severity, 'warning');
    assert.equal(active[0].dedup_key, 'fleet:oom-kill:m5');
    assert.equal(active[0].title, 'OOM kill detected on m5');
    assert.equal(active[0].detail, '+1 OOM kill(s) since previous sample (total 1 since boot)');
  });

  it('stays quiet when oom_kill_count is 0 -> 0', () => {
    const db = tmpDb();
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 1000, extra: { oom_kill_count: 0 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: { oom_kill_count: 0 } });

    const res = evaluateOomKillAlerts(db);
    assert.equal(res.fired.length, 0);
    assert.equal(getActiveAlerts(db).length, 0);
  });

  it('stays quiet when oom_kill_count resets 2 -> 0 after a reboot', () => {
    const db = tmpDb();
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 5000, extra: { oom_kill_count: 2 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 45, extra: { oom_kill_count: 0 } });

    const res = evaluateOomKillAlerts(db);
    assert.equal(res.fired.length, 0);
    assert.equal(getActiveAlerts(db).length, 0);
  });

  it('stays quiet when uptime drops even if counter is higher after reboot', () => {
    const db = tmpDb();
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 5000, extra: { oom_kill_count: 1 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 45, extra: { oom_kill_count: 2 } });

    const res = evaluateOomKillAlerts(db);
    assert.equal(res.fired.length, 0);
    assert.equal(getActiveAlerts(db).length, 0);
  });

  it('does not crash or auto-close on 1 -> 1 flat samples', () => {
    const db = tmpDb();
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 1000, extra: { oom_kill_count: 0 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: { oom_kill_count: 1 } });
    assert.equal(evaluateOomKillAlerts(db).fired.length, 1);

    // Next sample is flat at 1.
    insertFleetRow(db, { receivedAt: '2026-12-29T10:01:00.000Z', uptime_s: 1060, extra: { oom_kill_count: 1 } });
    const res = evaluateOomKillAlerts(db);
    assert.equal(res.fired.length, 0);
    assert.equal(getActiveAlerts(db).length, 1, 'open alert must not auto-close on flat sample');
  });

  it('stays quiet on missing, malformed, or invalid extra payloads', () => {
    const db = tmpDb();
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 1000, extra: undefined });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: '{not-json' });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:01:00.000Z', uptime_s: 1060, extra: { oom_kill_count: '2' } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:01:30.000Z', uptime_s: 1090, extra: { oom_kill_count: -1 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:02:00.000Z', uptime_s: 1120, extra: { oom_kill_count: 1.5 } });

    const res = evaluateOomKillAlerts(db);
    assert.equal(res.fired.length, 0);
    assert.equal(getActiveAlerts(db).length, 0);
    assert.equal(parseOomSample({ extra: '[]' }), null);
  });

  it('detects an increase across a 5-min window even when followed by flat pushes', () => {
    const db = tmpDb();
    // Baseline before previous collector run
    insertFleetRow(db, { receivedAt: '2026-12-29T09:59:30.000Z', uptime_s: 970, extra: { oom_kill_count: 0 } });
    // Jump + flat pushes between cycles
    insertFleetRow(db, { receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: { oom_kill_count: 2 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:01:00.000Z', uptime_s: 1060, extra: { oom_kill_count: 2 } });
    insertFleetRow(db, { receivedAt: '2026-12-29T10:01:30.000Z', uptime_s: 1090, extra: { oom_kill_count: 2 } });

    const res = evaluateOomKillAlerts(db, { since: '2026-12-29T10:00:00.000Z' });
    assert.equal(res.fired.length, 1);
    assert.equal(res.fired[0].delta, 2);
    assert.equal(res.fired[0].latestCount, 2);

    // Operator resolves the alert; next cycle sees only flat samples since 10:02:00.
    db.prepare('UPDATE alerts SET resolved_at = ?').run('2026-12-29T10:02:00.000Z');
    insertFleetRow(db, { receivedAt: '2026-12-29T10:02:30.000Z', uptime_s: 1150, extra: { oom_kill_count: 2 } });
    const res2 = evaluateOomKillAlerts(db, { since: '2026-12-29T10:02:00.000Z' });
    assert.equal(res2.fired.length, 0);
    assert.equal(getActiveAlerts(db).length, 0, 'resolved alert must not re-open on flat samples');
  });

  it('allows detection when uptime_s is null on either sample', () => {
    assert.deepEqual(
      detectOomIncrease([
        { oom_kill_count: 0, uptime_s: null },
        { oom_kill_count: 1, uptime_s: 120 },
      ]),
      { delta: 1, latestCount: 1 },
    );
    assert.deepEqual(
      detectOomIncrease([
        { oom_kill_count: 1, uptime_s: 120 },
        { oom_kill_count: 3, uptime_s: null },
      ]),
      { delta: 2, latestCount: 3 },
    );
  });

  it('tracks hosts independently and deduplicates repeated increases while open', () => {
    const db = tmpDb();
    insertFleetRow(db, { hostname: 'm5', receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 1000, extra: { oom_kill_count: 0 } });
    insertFleetRow(db, { hostname: 'm5', receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: { oom_kill_count: 1 } });
    insertFleetRow(db, { hostname: 'nas', receivedAt: '2026-12-29T10:00:00.000Z', uptime_s: 1000, extra: { oom_kill_count: 0 } });
    insertFleetRow(db, { hostname: 'nas', receivedAt: '2026-12-29T10:00:30.000Z', uptime_s: 1030, extra: { oom_kill_count: 0 } });

    assert.equal(evaluateOomKillAlerts(db).fired.length, 1);
    insertFleetRow(db, { hostname: 'm5', receivedAt: '2026-12-29T10:01:00.000Z', uptime_s: 1060, extra: { oom_kill_count: 3 } });
    const res = evaluateOomKillAlerts(db);
    assert.equal(res.fired.length, 1);
    assert.equal(res.fired[0].delta, 2);
    assert.equal(res.fired[0].latestCount, 3);

    const active = getActiveAlerts(db);
    assert.equal(active.length, 1);
    assert.equal(active[0].detail, '+2 OOM kill(s) since previous sample (total 3 since boot)');
  });
});
