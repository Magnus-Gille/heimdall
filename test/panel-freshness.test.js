'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { openDatabase, getActiveAlerts, upsertPanel } = require('../src/db');
const { checkPanelFreshness, validatePanelFreshness, loadPanelFreshness } = require('../src/panel-freshness');

function tmpDb() {
  return openDatabase(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-pf-')), 't.db'));
}
const DEFS = validatePanelFreshness({
  'nas-backup/last-run': {
    description: 'NAS backup job', expected_interval_hours: 24,
    warning_after_intervals: 1.5, critical_after_intervals: 3, host: 'nas',
  },
});
const H = 3600000;
function push(db, ageH, now) {
  upsertPanel(db, { service: 'nas-backup', panel: 'last-run', kind: 'status', data: { state: 'pass' }, updated_at: now - ageH * H });
}

describe('checkPanelFreshness', () => {
  const now = Date.now();
  it('stays quiet for a fresh panel', () => {
    const db = tmpDb(); push(db, 10, now);
    checkPanelFreshness(db, DEFS, now);
    assert.equal(getActiveAlerts(db).length, 0);
    db.close();
  });
  it('warns, then goes critical, then resolves when pushed again', () => {
    const db = tmpDb(); push(db, 40, now);
    checkPanelFreshness(db, DEFS, now);
    assert.equal(getActiveAlerts(db)[0].severity, 'warning');
    push(db, 80, now);
    checkPanelFreshness(db, DEFS, now);
    const a = getActiveAlerts(db);
    assert.equal(a.length, 1);
    assert.equal(a[0].severity, 'critical');
    assert.equal(a[0].host, 'nas');
    push(db, 1, now);
    checkPanelFreshness(db, DEFS, now);
    assert.equal(getActiveAlerts(db).length, 0);
    db.close();
  });
  it('does not alert for a panel that was never pushed or is not declared', () => {
    const db = tmpDb();
    checkPanelFreshness(db, DEFS, now);
    upsertPanel(db, { service: 'other', panel: 'x', kind: 'status', data: { state: 'pass' }, updated_at: now - 999 * H });
    checkPanelFreshness(db, DEFS, now);
    assert.equal(getActiveAlerts(db).length, 0);
    db.close();
  });
});

describe('panel_freshness config', () => {
  it('rejects bad keys and thresholds', () => {
    assert.throws(() => validatePanelFreshness({ nope: {} }), /service\/panel/);
    assert.throws(() => validatePanelFreshness({ 'a/b': { expected_interval_hours: 1, warning_after_intervals: 2, critical_after_intervals: 2 } }), /exceed/);
    assert.throws(() => validatePanelFreshness({ 'a/b': { expected_interval_hours: 0, warning_after_intervals: 1, critical_after_intervals: 2 } }), /positive/);
  });
  it('the committed config loads and declares the backup panels with a known cadence', () => {
    const defs = loadPanelFreshness();
    assert.deepEqual(Object.keys(defs).sort(), ['mimir/offsite', 'munin/nas-backup', 'munin/offsite']);
    for (const def of Object.values(defs)) assert.equal(def.expectedIntervalHours, 24);
  });
});
