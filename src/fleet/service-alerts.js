'use strict';

/**
 * service-alerts.js — alert when a fleet host reports failed/restart-looping
 * systemd services or unproxied standalone model-server processes (HEIM-81).
 *
 * Uses only metadata stored in `fleet_metrics.extra` (`services` and
 * `unproxied_model_servers`). Older agents that omit those arrays are ignored
 * so existing alerts are neither falsely opened nor prematurely resolved.
 */

const { createAlert, resolveAlertByDedupKey, getLatestFleetMetric } = require('../db');

const CATEGORY = 'service';
const SOURCE = 'fleet-services';
const RESTART_LOOP_THRESHOLD = 5;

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

function isServiceProblem(svc) {
  if (!svc || typeof svc !== 'object') return false;
  if (svc.state === 'failed') return true;
  if (svc.sub_state === 'failed' || svc.sub_state === 'auto-restart') return true;
  if (typeof svc.restarts === 'number' && Number.isFinite(svc.restarts) && svc.restarts >= RESTART_LOOP_THRESHOLD) {
    return true;
  }
  return false;
}

/**
 * Pure: inspect a parsed `fleet_metrics.extra` object and return structured
 * service / unproxied-model-server findings. Each key is `null` when that
 * telemetry field was not reported by the agent.
 */
function findServiceIssues(extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
    return { problemServices: null, unproxiedServers: null };
  }
  const problemServices = Array.isArray(extra.services)
    ? extra.services.filter((s) => s && typeof s.unit === 'string' && isServiceProblem(s))
    : null;
  const unproxiedServers = Array.isArray(extra.unproxied_model_servers)
    ? extra.unproxied_model_servers.filter((u) => u && typeof u.comm === 'string' && u.comm)
    : null;
  return { problemServices, unproxiedServers };
}

function describeProblemService(s) {
  const parts = [];
  if (s.state === 'failed' || s.sub_state === 'failed') parts.push('failed');
  else if (s.sub_state === 'auto-restart') parts.push('auto-restart');
  if (typeof s.restarts === 'number' && s.restarts >= RESTART_LOOP_THRESHOLD) {
    parts.push(`${s.restarts} restarts`);
  }
  return `${s.unit}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

/**
 * Evaluate the latest `fleet_metrics` push per host for failed/restart-looping
 * systemd services and unproxied standalone model-server processes.
 */
function evaluateServiceAlerts(db, opts = {}) {
  const create = opts.createAlert || createAlert;
  const resolve = opts.resolveAlertByDedupKey || resolveAlertByDedupKey;
  const getLatest = opts.getLatestFleetMetric || getLatestFleetMetric;

  const hosts = db.prepare('SELECT DISTINCT hostname FROM fleet_metrics ORDER BY hostname').all();
  const fired = [];
  const resolved = [];

  for (const { hostname } of hosts) {
    if (!hostname) continue;
    const row = getLatest(db, hostname);
    if (!row) continue;
    const extra = parseExtra(row.extra);
    const { problemServices, unproxiedServers } = findServiceIssues(extra);

    if (problemServices !== null) {
      const dedupKey = `fleet:service-loop:${hostname}`;
      if (problemServices.length > 0) {
        const listed = problemServices.slice(0, 5).map(describeProblemService).join(', ');
        const more = problemServices.length > 5 ? ` (+${problemServices.length - 5} more)` : '';
        const title = `Service restart loop or failure on ${hostname}`;
        const detail = `${problemServices.length} unhealthy service(s): ${listed}${more}`;
        const alertId = create(db, hostname, CATEGORY, 'warning', title, detail, {
          dedup_key: dedupKey,
          source: SOURCE,
        });
        fired.push({ hostname, kind: 'service-loop', count: problemServices.length, alertId });
      } else if (resolve(db, dedupKey) > 0) {
        resolved.push({ hostname, kind: 'service-loop' });
      }
    }

    if (unproxiedServers !== null) {
      const dedupKey = `fleet:unproxied-model:${hostname}`;
      if (unproxiedServers.length > 0) {
        const listed = unproxiedServers
          .slice(0, 5)
          .map((u) => (u.unit ? `${u.comm} (${u.unit})` : u.comm))
          .join(', ');
        const more = unproxiedServers.length > 5 ? ` (+${unproxiedServers.length - 5} more)` : '';
        const title = `Unproxied model server on ${hostname}`;
        const detail = `${unproxiedServers.length} standalone model-server process(es) outside managed proxy: ${listed}${more}`;
        const alertId = create(db, hostname, CATEGORY, 'warning', title, detail, {
          dedup_key: dedupKey,
          source: SOURCE,
        });
        fired.push({ hostname, kind: 'unproxied-model', count: unproxiedServers.length, alertId });
      } else if (resolve(db, dedupKey) > 0) {
        resolved.push({ hostname, kind: 'unproxied-model' });
      }
    }
  }

  return { fired, resolved, checked: hosts.length };
}

module.exports = {
  evaluateServiceAlerts,
  findServiceIssues,
  isServiceProblem,
  RESTART_LOOP_THRESHOLD,
  CATEGORY,
  SOURCE,
};
