'use strict';

/**
 * oom-alerts.js — alert when a fleet host records a new OOM kill (HEIM-81).
 *
 * `extra.oom_kill_count` is a monotonic counter since boot. We raise a warning
 * alert only when the counter strictly increases within the same boot (i.e.
 * uptime did not drop between samples) and the latest count is > 0.
 *
 * Flat samples neither close an open alert nor re-open a resolved one: once
 * raised, an OOM-kill alert remains open for operator review/acknowledgement
 * or until `alert-reaper.js` ages it out.
 */

const { createAlert } = require('../db');

const CATEGORY = 'memory';
const SOURCE = 'fleet-oom';
const DEFAULT_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

function parseExtra(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseOomSample(row) {
  if (!row || typeof row !== 'object') return null;
  const extra = parseExtra(row.extra);
  if (!extra) return null;
  const count = extra.oom_kill_count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return null;
  const uptime = (typeof row.uptime_s === 'number' && Number.isFinite(row.uptime_s) && row.uptime_s >= 0)
    ? row.uptime_s
    : null;
  return {
    id: row.id ?? null,
    received_at: row.received_at ?? row.timestamp ?? null,
    oom_kill_count: count,
    uptime_s: uptime,
  };
}

function didReboot(prev, curr) {
  return prev.uptime_s != null && curr.uptime_s != null && curr.uptime_s < prev.uptime_s;
}

/**
 * Pure: inspect chronologically ordered (oldest→newest) valid OOM samples for
 * one host and return `{ delta, latestCount }` if an OOM-kill increase occurred
 * during the current boot segment, else null.
 */
function detectOomIncrease(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const latest = samples[samples.length - 1];
  if (!latest || latest.oom_kill_count <= 0) return null;

  // Walk backwards from latest and stop at any reboot boundary so pre-reboot
  // counters are never compared with post-reboot counters.
  let bootStart = samples.length - 1;
  for (let i = samples.length - 1; i >= 1; i -= 1) {
    if (didReboot(samples[i - 1], samples[i])) break;
    bootStart = i - 1;
  }
  if (bootStart >= samples.length - 1) return null;

  let delta = 0;
  for (let i = bootStart + 1; i < samples.length; i += 1) {
    const step = samples[i].oom_kill_count - samples[i - 1].oom_kill_count;
    if (step > 0) delta += step;
  }
  if (delta <= 0) return null;
  return { delta, latestCount: latest.oom_kill_count };
}

function loadHostSamples(db, hostname, sinceIso) {
  if (sinceIso) {
    const recent = db.prepare(
      `SELECT id, received_at, uptime_s, extra
       FROM fleet_metrics
       WHERE hostname = ? AND received_at > ?
       ORDER BY received_at DESC, id DESC`
    ).all(hostname, sinceIso);
    if (recent.length === 0) return [];
    const baselineRows = db.prepare(
      `SELECT id, received_at, uptime_s, extra
       FROM fleet_metrics
       WHERE hostname = ? AND received_at <= ?
       ORDER BY received_at DESC, id DESC
       LIMIT 50`
    ).all(hostname, sinceIso);
    const recentValid = recent.map(parseOomSample).filter(Boolean).reverse();
    if (recentValid.length === 0) return [];
    const baseline = baselineRows.map(parseOomSample).find(Boolean) || null;
    return baseline ? [baseline, ...recentValid] : recentValid;
  }

  // Without an explicit cutoff (e.g. direct unit calls), compare the two most
  // recent valid samples for the host.
  const rows = db.prepare(
    `SELECT id, received_at, uptime_s, extra
     FROM fleet_metrics
     WHERE hostname = ?
     ORDER BY received_at DESC, id DESC
     LIMIT 50`
  ).all(hostname);
  const valid = [];
  for (const row of rows) {
    const parsed = parseOomSample(row);
    if (parsed) valid.push(parsed);
    if (valid.length === 2) break;
  }
  return valid.reverse();
}

/**
 * Evaluate `fleet_metrics` for OOM-kill counter increases across all hosts.
 *
 * @param {object} db
 * @param {object} [opts] { createAlert?, since?, windowMs?, now? }
 * @returns {{fired: Array<{hostname:string,delta:number,latestCount:number,alertId:number|bigint}>, checked: number}}
 */
function evaluateOomKillAlerts(db, opts = {}) {
  const create = opts.createAlert || createAlert;
  let sinceIso = null;
  if (typeof opts.since === 'string' && Number.isFinite(Date.parse(opts.since))) {
    sinceIso = new Date(Date.parse(opts.since)).toISOString();
  } else if (Number.isFinite(opts.windowMs) && opts.windowMs > 0) {
    const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
    const clamped = Math.min(opts.windowMs, DEFAULT_MAX_WINDOW_MS);
    sinceIso = new Date(nowMs - clamped).toISOString();
  }

  const hosts = db.prepare(
    sinceIso
      ? 'SELECT DISTINCT hostname FROM fleet_metrics WHERE received_at > ? ORDER BY hostname'
      : 'SELECT DISTINCT hostname FROM fleet_metrics ORDER BY hostname'
  ).all(...(sinceIso ? [sinceIso] : []));

  const fired = [];
  for (const { hostname } of hosts) {
    if (!hostname) continue;
    const samples = loadHostSamples(db, hostname, sinceIso);
    const inc = detectOomIncrease(samples);
    if (!inc) continue;

    const dedupKey = `fleet:oom-kill:${hostname}`;
    const title = `OOM kill detected on ${hostname}`;
    const detail = `+${inc.delta} OOM kill(s) since previous sample (total ${inc.latestCount} since boot)`;
    const alertId = create(db, hostname, CATEGORY, 'warning', title, detail, {
      dedup_key: dedupKey,
      source: SOURCE,
    });
    fired.push({ hostname, delta: inc.delta, latestCount: inc.latestCount, alertId });
  }

  return { fired, checked: hosts.length };
}

module.exports = {
  evaluateOomKillAlerts,
  detectOomIncrease,
  parseOomSample,
  CATEGORY,
  SOURCE,
};
