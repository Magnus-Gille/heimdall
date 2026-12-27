'use strict';

/**
 * hardware-telemetry.js — unified hardware history & online/offline availability
 * model for the Heimdall retro command deck.
 *
 * Reads from the existing SQLite tables (`fleet_hosts`, `fleet_metrics`, `metrics`,
 * `metrics_rollup`) with zero schema migrations. Supports both preset windows
 * (`6h`, `24h`, `7d`, `30d`) and arbitrary zoom `[from, to]` intervals so zooming
 * into the graph fetches higher-resolution data from the server.
 */

const { getMetricHistoryWithRollup } = require('./db');
const { prepareChartData } = require('./charts');
const { buildMachines, isActiveMachine } = require('./fleet/render');
const { DEFAULTS: LIVENESS_DEFAULTS } = require('./fleet/liveness');

const PRESET_MS = Object.freeze({
  '6h': 6 * 3600 * 1000,
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000,
});

const MIN_WINDOW_MS = 5 * 60 * 1000;          // 5 minutes min zoom
const MAX_WINDOW_MS = 90 * 24 * 3600 * 1000;  // 90 days max span
const DEFAULT_POINTS = 260;
const MAX_POINTS = 600;

const METRIC_CANDIDATES = Object.freeze({
  cpu_pct: ['cpu_pct', 'cpu_busy_pct'],
  ram_used_pct: ['ram_used_pct', 'mem_used_pct'],
  temp_cpu_c: ['temp_cpu_c', 'cpu_temp'],
});

function parseInstant(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const asNum = Number(value);
  if (Number.isFinite(asNum) && asNum > 1e11) return asNum;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolve requested range or explicit [from, to] into a bounded window.
 * Returns { range, fromMs, toMs, fromIso, toIso, zoomed }.
 */
function parseTimeWindow({ range = '24h', from = null, to = null, now = Date.now() } = {}) {
  const fromParsed = parseInstant(from);
  const toParsed = parseInstant(to);

  if (fromParsed !== null && toParsed !== null && toParsed > fromParsed) {
    const clampedTo = Math.min(toParsed, now + 60 * 1000);
    let clampedFrom = Math.max(fromParsed, clampedTo - MAX_WINDOW_MS);
    if (clampedTo - clampedFrom < MIN_WINDOW_MS) {
      clampedFrom = clampedTo - MIN_WINDOW_MS;
    }
    return {
      range: 'custom',
      fromMs: clampedFrom,
      toMs: clampedTo,
      fromIso: new Date(clampedFrom).toISOString(),
      toIso: new Date(clampedTo).toISOString(),
      zoomed: true,
    };
  }

  const key = Object.prototype.hasOwnProperty.call(PRESET_MS, range) ? range : '24h';
  const span = PRESET_MS[key];
  const toMs = now;
  const fromMs = now - span;
  return {
    range: key,
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    zoomed: false,
  };
}

/**
 * Merge adjacent availability segments with identical states.
 */
function mergeSegments(segments) {
  const out = [];
  for (const seg of segments) {
    if (!seg || seg.to <= seg.from) continue;
    const prev = out[out.length - 1];
    if (prev && prev.state === seg.state && Math.abs(prev.to - seg.from) <= 1000) {
      prev.to = seg.to;
      prev.durationMs = prev.to - prev.from;
    } else {
      out.push({
        state: seg.state,
        from: seg.from,
        to: seg.to,
        durationMs: seg.to - seg.from,
      });
    }
  }
  return out;
}

/**
 * Pure: derive online / stale / offline / sleeping / nodata availability segments
 * from sorted sample timestamps (epoch ms) within [fromMs, toMs].
 *
 * For long windows (> 7d where hourly rollups are used), the expected sample
 * cadence widens automatically so hourly-rolled-up history does not read as
 * constant outages.
 */
function buildAvailabilitySegments(timestampsMs, fromMs, toMs, opts = {}) {
  const alwaysOn = opts.alwaysOn !== false && opts.alwaysOn !== 0;
  const spanMs = Math.max(1, toMs - fromMs);
  const longRange = opts.resolution === 'hourly' || spanMs > 7 * 24 * 3600 * 1000;

  const baseStaleMs = (opts.staleAfterS ?? opts.stale_after_s ?? LIVENESS_DEFAULTS.staleAfterS) * 1000;
  const baseOfflineMs = (opts.offlineAfterS ?? opts.offline_after_s ?? LIVENESS_DEFAULTS.offlineAfterS) * 1000;
  const baseSleepMs = (opts.sleepAfterS ?? opts.sleep_after_s ?? LIVENESS_DEFAULTS.sleepAfterS) * 1000;

  // Adapt stale threshold to observed sample cadence (e.g., 5m collector vs 30s push agent)
  // while keeping offline detection strict.
  const points = (Array.isArray(timestampsMs) ? timestampsMs : [])
    .filter((t) => Number.isFinite(t) && t >= fromMs && t <= toMs)
    .sort((a, b) => a - b);

  let medianCadenceMs = 60 * 1000;
  if (points.length >= 3) {
    const diffs = [];
    for (let i = 1; i < points.length; i++) diffs.push(points[i] - points[i - 1]);
    diffs.sort((a, b) => a - b);
    medianCadenceMs = diffs[Math.floor(diffs.length / 2)];
  }

  // In hourly-rollup spans, one sample per hour is healthy.
  const cadenceAllowanceMs = Math.min(10 * 60 * 1000, Math.round(medianCadenceMs * 1.5));
  const staleGapMs = longRange
    ? Math.max(baseStaleMs, 75 * 60 * 1000)
    : Math.max(baseStaleMs, 3 * 60 * 1000, cadenceAllowanceMs);
  const offlineGapMs = longRange
    ? Math.max(baseOfflineMs, 2 * 3600 * 1000)
    : Math.max(baseOfflineMs, staleGapMs * 2);
  const sleepGapMs = longRange
    ? Math.max(baseSleepMs, 2 * 3600 * 1000)
    : Math.max(baseSleepMs, 30 * 60 * 1000);
  const downState = alwaysOn ? 'offline' : 'sleeping';
  const downGapMs = alwaysOn ? offlineGapMs : sleepGapMs;

  if (!points.length) {
    return {
      uptimePct: null,
      outageCount: 0,
      sampleCount: 0,
      segments: [{ state: 'nodata', from: fromMs, to: toMs, durationMs: spanMs }],
    };
  }

  const raw = [];
  // Leading gap before first observed sample in window
  if (points[0] - fromMs > downGapMs) {
    raw.push({ state: 'nodata', from: fromMs, to: points[0] });
  } else if (points[0] > fromMs) {
    raw.push({ state: 'online', from: fromMs, to: points[0] });
  }

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const gap = b - a;
    if (gap <= staleGapMs) {
      raw.push({ state: 'online', from: a, to: b });
    } else if (gap <= downGapMs) {
      raw.push({ state: 'online', from: a, to: Math.min(b, a + staleGapMs) });
      raw.push({ state: 'stale', from: a + staleGapMs, to: b });
    } else {
      raw.push({ state: 'online', from: a, to: Math.min(b, a + staleGapMs) });
      raw.push({ state: 'stale', from: a + staleGapMs, to: Math.min(b, a + downGapMs) });
      raw.push({ state: downState, from: a + downGapMs, to: b });
    }
  }

  // Trailing interval from last observed sample to toMs
  const last = points[points.length - 1];
  const tailGap = toMs - last;
  if (tailGap <= staleGapMs) {
    raw.push({ state: 'online', from: last, to: toMs });
  } else if (tailGap <= downGapMs) {
    raw.push({ state: 'online', from: last, to: last + staleGapMs });
    raw.push({ state: 'stale', from: last + staleGapMs, to: toMs });
  } else {
    raw.push({ state: 'online', from: last, to: last + staleGapMs });
    raw.push({ state: 'stale', from: last + staleGapMs, to: last + downGapMs });
    raw.push({ state: downState, from: last + downGapMs, to: toMs });
  }

  const segments = mergeSegments(raw);
  let onlineMs = 0;
  let knownMs = 0;
  let outageCount = 0;
  for (const seg of segments) {
    if (seg.state === 'online') {
      onlineMs += seg.durationMs;
      knownMs += seg.durationMs;
    } else if (seg.state === 'stale' || seg.state === 'offline') {
      knownMs += seg.durationMs;
      if (seg.state === 'offline') outageCount += 1;
    }
  }

  return {
    uptimePct: knownMs > 0 ? Number(((onlineMs / knownMs) * 100).toFixed(1)) : null,
    outageCount,
    sampleCount: points.length,
    segments,
  };
}

function aliasNamesForHost(hostname, aliases = {}) {
  const names = new Set([hostname]);
  if (aliases && typeof aliases === 'object') {
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (canonical === hostname || alias === hostname) {
        names.add(alias);
        names.add(canonical);
      }
    }
  }
  return [...names].filter(Boolean);
}

/**
 * Fetch sorted sample timestamps (epoch ms) for a host across [fromIso, toIso].
 * Uses indexed `fleet_metrics(hostname, timestamp)` for raw windows, and
 * SQL-bucketed hourly timestamps (`metrics_rollup` + hourly GROUP BY) for
 * long/older windows so 30d/90d queries stay bounded and never stall the loop.
 */
function getHostSampleTimestamps(db, hostname, fromIso, toIso, aliases = {}, opts = {}) {
  const names = aliasNamesForHost(hostname, aliases);
  const placeholders = names.map(() => '?').join(', ');
  const useHourly = opts.resolution === 'hourly';

  let stamps;
  if (useHourly) {
    const rollupRows = db.prepare(`
      SELECT DISTINCT bucket AS ts FROM metrics_rollup
      WHERE host IN (${placeholders}) AND period = 'hourly' AND bucket >= ? AND bucket <= ?
      ORDER BY bucket ASC
    `).all(...names, fromIso, toIso);
    const metricHourly = db.prepare(`
      SELECT DISTINCT strftime('%Y-%m-%dT%H:00:00Z', timestamp) AS ts FROM metrics
      WHERE host IN (${placeholders}) AND timestamp >= ? AND timestamp <= ?
      ORDER BY ts ASC
    `).all(...names, fromIso, toIso);
    const fleetHourly = db.prepare(`
      SELECT DISTINCT strftime('%Y-%m-%dT%H:00:00Z', timestamp) AS ts FROM fleet_metrics
      WHERE hostname IN (${placeholders}) AND timestamp >= ? AND timestamp <= ?
      ORDER BY ts ASC
    `).all(...names, fromIso, toIso);
    stamps = rollupRows
      .concat(metricHourly, fleetHourly)
      .map((r) => Date.parse(r.ts))
      .filter(Number.isFinite);
  } else {
    const fleetRows = db.prepare(`
      SELECT timestamp AS ts FROM fleet_metrics
      WHERE hostname IN (${placeholders}) AND timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp ASC
    `).all(...names, fromIso, toIso);
    stamps = fleetRows.map((r) => Date.parse(r.ts)).filter(Number.isFinite);

    if (stamps.length === 0) {
      const metricRows = db.prepare(`
        SELECT DISTINCT timestamp AS ts FROM metrics
        WHERE host IN (${placeholders}) AND timestamp >= ? AND timestamp <= ?
        ORDER BY timestamp ASC
      `).all(...names, fromIso, toIso);
      stamps = metricRows.map((r) => Date.parse(r.ts)).filter(Number.isFinite);
    }
  }

  stamps.sort((a, b) => a - b);
  // Deduplicate timestamps within 10s so fan-out metrics don't inflate sampleCount
  const dedup = [];
  for (const t of stamps) {
    if (!dedup.length || t - dedup[dedup.length - 1] >= 10000) dedup.push(t);
  }
  return dedup;
}

function getHostMetricSeries(db, hostname, candidates, fromIso, toIso, aliases, targetPoints) {
  for (const metricName of candidates) {
    const raw = getMetricHistoryWithRollup(db, hostname, metricName, fromIso, toIso, aliases);
    if (raw && raw.length > 0) {
      return prepareChartData(raw, targetPoints);
    }
  }
  return [];
}

/**
 * Build full hardware telemetry payload for the retro command deck and
 * `/api/telemetry/history`.
 */
function getHardwareTelemetry(db, opts = {}) {
  const {
    host = 'all',
    range = '24h',
    from = null,
    to = null,
    points = DEFAULT_POINTS,
    now = Date.now(),
    thresholds = LIVENESS_DEFAULTS,
    aliases = {},
    baselineVersion = null,
  } = opts;

  const targetPoints = Math.max(40, Math.min(MAX_POINTS, Number(points) || DEFAULT_POINTS));
  const window = parseTimeWindow({ range, from, to, now });
  // Match getMetricHistoryWithRollup's 7d seam: anything reaching >= 7d ago uses hourly rollups.
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 3600 * 1000;
  const resolution = window.fromMs <= sevenDaysAgoMs + 60 * 1000 ? 'hourly' : 'raw';
  const allMachines = buildMachines(db, now, thresholds, { baselineVersion })
    .filter((m) => isActiveMachine(m) || !m.aliasOf);
  const activeMachines = allMachines.filter(isActiveMachine);

  const selected = host && host !== 'all'
    ? allMachines.filter((m) => m.hostname === host)
    : activeMachines;

  const hosts = selected.map((m) => {
    const timestamps = getHostSampleTimestamps(db, m.hostname, window.fromIso, window.toIso, aliases, { resolution });
    const availability = buildAvailabilitySegments(timestamps, window.fromMs, window.toMs, {
      alwaysOn: m.always_on,
      resolution,
      staleAfterS: thresholds?.staleAfterS ?? thresholds?.stale_after_s,
      offlineAfterS: thresholds?.offlineAfterS ?? thresholds?.offline_after_s,
      sleepAfterS: thresholds?.sleepAfterS ?? thresholds?.sleep_after_s,
    });

    const cpu = getHostMetricSeries(db, m.hostname, METRIC_CANDIDATES.cpu_pct, window.fromIso, window.toIso, aliases, targetPoints);
    const ram = getHostMetricSeries(db, m.hostname, METRIC_CANDIDATES.ram_used_pct, window.fromIso, window.toIso, aliases, targetPoints);
    const temp = getHostMetricSeries(db, m.hostname, METRIC_CANDIDATES.temp_cpu_c, window.fromIso, window.toIso, aliases, targetPoints);

    return {
      hostname: m.hostname,
      label: m.label || m.hostname,
      state: m.state,
      always_on: m.always_on === true || m.always_on === 1,
      platform: m.platform || null,
      ip: m.ip || null,
      latest: {
        cpu_pct: m.cpu_pct ?? null,
        ram_used_pct: m.ram_used_pct ?? null,
        ram_used_mb: m.ram_used_mb ?? null,
        ram_total_mb: m.ram_total_mb ?? null,
        temp_cpu_c: m.temp_cpu_c ?? null,
        uptime_s: m.uptime_s ?? null,
        lastSeen: m.lastSeen || null,
        lastSeenAgeS: m.lastSeenAgeS ?? null,
      },
      availability,
      series: {
        cpu_pct: cpu,
        ram_used_pct: ram,
        temp_cpu_c: temp,
      },
    };
  });

  return {
    generatedAt: new Date(now).toISOString(),
    window: {
      range: window.range,
      resolution,
      from: window.fromMs,
      to: window.toMs,
      fromIso: window.fromIso,
      toIso: window.toIso,
      zoomed: window.zoomed,
    },
    availableHosts: activeMachines.map((m) => ({
      hostname: m.hostname,
      label: m.label || m.hostname,
      state: m.state,
      always_on: m.always_on === true || m.always_on === 1,
      cpu_pct: m.cpu_pct ?? null,
      ram_used_pct: m.ram_used_pct ?? null,
      temp_cpu_c: m.temp_cpu_c ?? null,
      uptime_s: m.uptime_s ?? null,
      lastSeen: m.lastSeen || null,
    })),
    hosts,
  };
}

module.exports = {
  PRESET_MS,
  parseTimeWindow,
  buildAvailabilitySegments,
  getHostSampleTimestamps,
  getHardwareTelemetry,
};
