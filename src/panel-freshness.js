'use strict';

/**
 * panel-freshness.js — alert when a pushed panel with a KNOWN cadence goes silent (HEIM-117).
 *
 * A producer that dies (for example a job running on the NAS) simply stops
 * pushing; the panel then only turns "stale" in the UI. Only panels declared in
 * `panel_freshness` of heimdall.config.json are checked, because the cadence of
 * an arbitrary panel is unknown and guessing would page on every slow producer.
 * A panel that has never been pushed is not alerted on (nothing proves it should
 * exist), so adding an entry before the first push cannot raise a false alarm.
 *
 * Config shape: "service/panel": { description, expected_interval_hours,
 *   warning_after_intervals, critical_after_intervals, host? }
 */

const fs = require('fs');
const path = require('path');
const { createAlert, resolveAlertByDedupKey } = require('./db');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'heimdall.config.json');
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}$/;

function pos(v, key, field) {
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`Invalid panel_freshness for ${JSON.stringify(key)}.${field}: must be a positive finite number`);
  }
  return v;
}

function validatePanelFreshness(raw) {
  if (raw == null) return Object.freeze({});
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid panel_freshness: must be an object');
  }
  const out = {};
  for (const [key, def] of Object.entries(raw)) {
    if (!KEY_RE.test(key)) throw new Error(`Invalid panel_freshness key ${JSON.stringify(key)}: expected "service/panel"`);
    if (!def || typeof def !== 'object' || Array.isArray(def)) throw new Error(`Invalid panel_freshness for ${JSON.stringify(key)}: expected an object`);
    const expected = pos(def.expected_interval_hours, key, 'expected_interval_hours');
    const warn = pos(def.warning_after_intervals, key, 'warning_after_intervals');
    const crit = pos(def.critical_after_intervals, key, 'critical_after_intervals');
    if (crit <= warn) throw new Error(`Invalid panel_freshness for ${JSON.stringify(key)}.critical_after_intervals: must exceed warning_after_intervals`);
    out[key] = Object.freeze({
      description: typeof def.description === 'string' && def.description.trim() ? def.description.trim() : key,
      expectedIntervalHours: expected,
      warningHours: expected * warn,
      criticalHours: expected * crit,
      host: typeof def.host === 'string' && def.host ? def.host : 'control-node',
    });
  }
  return Object.freeze(out);
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function loadPanelFreshness(configPath = process.env.HEIMDALL_CONFIG_PATH || DEFAULT_CONFIG_PATH) {
  const canonical = readJson(DEFAULT_CONFIG_PATH).panel_freshness;
  if (configPath !== DEFAULT_CONFIG_PATH) {
    const overlay = readJson(configPath);
    if (Object.prototype.hasOwnProperty.call(overlay, 'panel_freshness')) return validatePanelFreshness(overlay.panel_freshness);
  }
  return validatePanelFreshness(canonical);
}

/** Evaluate every declared panel; raises/refreshes/resolves one alert per panel. */
function checkPanelFreshness(db, defs = loadPanelFreshness(), now = Date.now()) {
  for (const [key, def] of Object.entries(defs)) {
    const [service, panel] = key.split('/');
    const title = `Panel stale: ${key}`;
    const dedup = `heimdall:panel-stale:${key}`;
    const row = db.prepare('SELECT updated_at FROM panels WHERE service = ? AND panel = ?').get(service, panel);
    if (!row || !Number.isFinite(Number(row.updated_at))) continue;
    const ageH = (now - Number(row.updated_at)) / 3600000;
    const ageStr = ageH >= 1 ? `${Math.floor(ageH)}h ${Math.floor((ageH % 1) * 60)}m` : `${Math.floor(ageH * 60)}m`;
    const base = `${def.description} · expected every ${def.expectedIntervalHours}h · last pushed ${ageStr} ago`;
    if (ageH > def.criticalHours) {
      createAlert(db, def.host, 'panel', 'critical', title, `${base} · threshold: >${def.criticalHours}h critical`, { dedup_key: dedup, source: 'panel-freshness' });
    } else if (ageH > def.warningHours) {
      createAlert(db, def.host, 'panel', 'warning', title, `${base} · threshold: >${def.warningHours}h warning`, { dedup_key: dedup, source: 'panel-freshness' });
    } else {
      resolveAlertByDedupKey(db, dedup);
    }
  }
}

module.exports = { loadPanelFreshness, validatePanelFreshness, checkPanelFreshness };
