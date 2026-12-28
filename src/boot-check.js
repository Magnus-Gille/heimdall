'use strict';

/**
 * Post-boot service health check (issue #7).
 *
 * Runs ~90s after boot and then every five minutes as a systemd oneshot
 * (systemd/heimdall-boot-check.{service,timer}).
 * After a power outage or reboot, a service may be running-but-broken or may have failed
 * to start with no auto-restart. This check probes each registered service that should be
 * up on the LOCAL host (control-node), raises a Heimdall dashboard alert AND sends a Telegram
 * alert via Ratatoskr if any are down, and clears the alert once everything is healthy.
 *
 * The pure pieces (selectBootServices, buildAlertMessage) and the orchestrator
 * (performBootCheck, with injectable probe/notify/services) are unit-tested in
 * test/boot-check.test.js without touching the network.
 */

const HOST = 'control-node';
const DEFAULT_TIMEOUT_MS = 5000;
// A couple of services (heimdall, ratatoskr) are only reachable via the Tailscale IP,
// so the boot check tolerates the tailnet still settling: the timer fires at
// OnBootSec=90 and each down service is retried up to 4× (5s apart, ~15s) before it's
// declared down. This makes a false "down after boot" alert from a slow tailnet unlikely.
const DEFAULT_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 5000;
const ALERT_TITLE = 'Service(s) down after boot';
const COLLECTOR_WATCHDOG_ALERT_TITLE = 'Collector stopped or unhealthy';
const COLLECTOR_WATCHDOG_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Validate the collector's durable health contract from an independent timer.
 * This is deliberately separate from collector.js: if the collector process or
 * timer stops, this process can still turn the last known evidence into an
 * alert instead of treating an old success row as current.
 */
function collectorHealthEvidence(db, checkedAt, maxAgeMs = COLLECTOR_WATCHDOG_MAX_AGE_MS) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    return { healthy: false, reason: 'collector watchdog freshness window is malformed' };
  }
  const rows = db.prepare(`
    SELECT metric, value, timestamp, metadata
    FROM metrics
    WHERE host = 'control-node' AND metric IN ('collector_success', 'collector_last_run', 'collector_last_error')
    ORDER BY timestamp DESC
  `).all();
  const latest = {};
  for (const row of rows) {
    if (!latest[row.metric]) latest[row.metric] = row;
  }
  const success = latest.collector_success;
  const lastRun = latest.collector_last_run;
  if (!success || !lastRun) return { healthy: false, reason: 'collector health evidence is missing' };
  if (success.timestamp !== lastRun.timestamp) {
    return { healthy: false, reason: 'collector health evidence belongs to different cycles' };
  }
  if (success.value !== 1) {
    let storedError = null;
    const errRow = latest.collector_last_error;
    if (errRow && errRow.timestamp === success.timestamp && errRow.metadata) {
      try {
        const parsed = typeof errRow.metadata === 'string' ? JSON.parse(errRow.metadata) : errRow.metadata;
        if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
          storedError = parsed.error.trim();
        }
      } catch { /* ignore malformed metadata */ }
    }
    return {
      healthy: false,
      reason: storedError ? `last collector cycle failed: ${storedError}` : 'last collector cycle failed',
    };
  }
  if (!Number.isFinite(Number(lastRun.value)) || Number(lastRun.value) <= 0) {
    return { healthy: false, reason: 'collector run timestamp is malformed' };
  }
  const checkedMs = Date.parse(checkedAt);
  const runMs = Number(lastRun.value) * 1000;
  if (!Number.isFinite(checkedMs) || !Number.isFinite(runMs)) {
    return { healthy: false, reason: 'collector watchdog clock is malformed' };
  }
  const ageMs = checkedMs - runMs;
  if (ageMs < 0 || ageMs > maxAgeMs) {
    return { healthy: false, reason: `collector last ran ${Math.round(ageMs / 60000)}min ago` };
  }
  return { healthy: true, reason: null };
}

/** Persist the watchdog state so a stopped collector remains visible. */
function reconcileCollectorWatchdog(db, checkedAt, maxAgeMs = COLLECTOR_WATCHDOG_MAX_AGE_MS) {
  const evidence = collectorHealthEvidence(db, checkedAt, maxAgeMs);
  const { createAlert, resolveAlert } = require('./alerts');
  if (evidence.healthy) {
    resolveAlert(db, 'control-node', COLLECTOR_WATCHDOG_ALERT_TITLE);
  } else {
    createAlert(db, 'control-node', 'system', 'critical', COLLECTOR_WATCHDOG_ALERT_TITLE, evidence.reason, {
      dedup_key: 'heimdall:collector-watchdog',
      source: 'boot-check',
    });
  }
  return evidence;
}

/**
 * Pure: pick the services a boot check on control-node should probe over HTTP.
 * Local, long-running HTTP services only:
 *   - host === 'control-node'        (local box; matches the hard-coded host id used elsewhere)
 *   - has a health_url             (something to probe)
 *   - no ssh_host                  (ssh_host ⇒ remote-only, e.g. mimir on the nas)
 *   - no type                      (type 'timer'/'static' have no JSON health endpoint)
 */
function selectBootServices(services) {
  return (services || []).filter(
    (s) => s && s.host === HOST && s.health_url && !s.ssh_host && !s.type
  );
}

/** Pure: build the Telegram/alert message body for a set of down services. */
function buildAlertMessage(down, total) {
  const lines = down.map((d) => `• ${d.name} (${d.url}) — ${d.error || 'down'}`);
  return (
    `🚨 Heimdall boot check: ${down.length}/${total} service(s) down on ${HOST} after boot:\n` +
    lines.join('\n')
  );
}

/** Single HTTP liveness probe of one service's health_url. Never throws. */
async function probeUrl(svc, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(svc.health_url, { signal: controller.signal });
    return {
      name: svc.name,
      url: svc.health_url,
      up: resp.ok,
      status: resp.status,
      latency_ms: Date.now() - start,
      error: resp.ok ? null : `HTTP ${resp.status}`,
    };
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    return {
      name: svc.name,
      url: svc.health_url,
      up: false,
      status: null,
      latency_ms: Date.now() - start,
      error: aborted ? `timeout after ${timeoutMs}ms` : (err && err.message) || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Probe a service, retrying a down result a few times — services may still be settling
 * shortly after boot, so one slow response shouldn't trigger a false alarm. `probe` is
 * injectable for testing.
 */
async function probeServiceWithRetry(svc, opts = {}) {
  const {
    probe = probeUrl,
    attempts = DEFAULT_ATTEMPTS,
    delayMs = DEFAULT_RETRY_DELAY_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = opts;
  let last;
  for (let i = 0; i < attempts; i++) {
    last = await probe(svc, timeoutMs);
    if (last.up) return { ...last, attempts: i + 1 };
    if (i < attempts - 1) await sleep(delayMs);
  }
  return { ...last, attempts };
}

/**
 * Probe all eligible services, persist metrics, manage the boot-down alert, and
 * (optionally) push a Telegram alert. All side-effecting dependencies are injectable:
 *   - services: the registry        (default: loadServiceRegistry())
 *   - probe:    (svc) => Promise<result>  (default: probeServiceWithRetry wrapper)
 *   - notify:   (text) => Promise<void>   (default: null → Telegram skipped)
 *
 * A Telegram failure is logged but never aborts the check. createAlert/resolveAlert are
 * idempotent (dedupe on host+title), so periodic re-running is safe. Telegram is
 * sent only when the condition first becomes active, not on every failed probe.
 */
async function performBootCheck(db, timestamp, opts = {}) {
  const {
    insertMetrics,
    markCriticalAlertNotificationSent,
    markCriticalAlertNotificationFailed,
  } = require('./db');
  const { safeDeliveryError } = require('./notify');
  const { createAlert, resolveAlert } = require('./alerts');
  const {
    services = require('./drift').loadServiceRegistry(),
    probe = (svc) => probeServiceWithRetry(svc),
    notify = null,
  } = opts;

  const selected = selectBootServices(services);
  const collectorHealth = reconcileCollectorWatchdog(db, timestamp, opts.collectorMaxAgeMs);
  // The collector normally drains the durable critical-alert outbox, but that
  // cannot notify when the collector is precisely the failed component.  The
  // independent boot-check timer therefore drains it while a watchdog alert is
  // active. In tests, `notify` is an injected function; production only wires
  // it after the configured private destination has been validated in run().
  let collectorNotified = false;
  if (notify && !collectorHealth.healthy) {
    try {
      const { sendCriticalAlertNotifications } = require('./notify');
      const result = await sendCriticalAlertNotifications(db, {
        now: () => new Date(timestamp),
        // sendTelegram's chat-id argument is intentionally ignored by the
        // injected adapter; run() has already bound notify to the private
        // configured destination.
        chatId: 1,
        sendTelegram: async (_chatId, text) => notify(text),
      });
      collectorNotified = result.sent > 0;
    } catch (err) {
      console.error('  Boot check: collector watchdog notification failed:', safeDeliveryError(err));
    }
  }
  if (selected.length === 0) {
    // An empty selection usually means the config failed to load — don't false-alarm.
    console.warn('  Boot check: no local HTTP services to probe (config load issue?)');
  }

  // Guard each probe: a probe should never throw, but one that does must not abort
  // Promise.all and skip the metric/alert writes below — treat a throw as "down".
  const results = await Promise.all(
    selected.map(async (svc) => {
      try {
        return await probe(svc);
      } catch (err) {
        return { name: svc.name, url: svc.health_url, up: false, status: null, latency_ms: null, error: (err && err.message) || String(err) };
      }
    })
  );
  const down = results.filter((r) => !r.up);

  insertMetrics(db, [
    { timestamp, host: HOST, metric: 'boot_check_healthy', value: down.length === 0 ? 1 : 0, unit: 'boolean', metadata: null },
    { timestamp, host: HOST, metric: 'boot_check_down_count', value: down.length, unit: 'count', metadata: down.length ? { down: down.map((d) => d.name) } : null },
  ]);

  let notified = collectorNotified;
  if (down.length > 0) {
    const message = buildAlertMessage(down, selected.length);
    const alreadyActive = !!db.prepare(
      'SELECT id FROM alerts WHERE host = ? AND title = ? AND resolved_at IS NULL'
    ).get(HOST, ALERT_TITLE);
    const alertId = createAlert(db, HOST, 'system', 'critical', ALERT_TITLE, message);
    if (notify && !alreadyActive) {
      try {
        await notify(message);
        markCriticalAlertNotificationSent(db, alertId, new Date().toISOString());
        notified = true;
      } catch (err) {
        const errorClass = safeDeliveryError(err);
        markCriticalAlertNotificationFailed(
          db,
          alertId,
          errorClass,
          new Date(Date.now() + 60_000).toISOString(),
        );
        console.error(`  Boot check: Telegram alert failed: ${errorClass}`);
      }
    }
  } else {
    resolveAlert(db, HOST, ALERT_TITLE); // idempotent — clear once everything is healthy
  }

  return {
    checked: selected.length,
    up: selected.length - down.length,
    down,
    alerted: down.length > 0,
    notified,
    collectorHealthy: collectorHealth.healthy,
    collectorReason: collectorHealth.reason,
  };
}

async function run() {
  const { openDatabase } = require('./db');
  const { sendTelegram, parseChatId } = require('./notify');
  const { loadServicesWithMeta } = require('./config/services');
  const { loadDiskThresholds } = require('./config/disk-thresholds');
  const { assertSafeStartupTargets } = require('./config/live-config');
  const startupRegistry = loadServicesWithMeta();
  assertSafeStartupTargets(startupRegistry.services);
  loadDiskThresholds();
  const db = openDatabase(); // DB_PATH comes from the systemd unit's Environment=
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] Starting boot health check`);

  try {
    let notify = null;
    const chatIdRaw = process.env.HEIMDALL_NOTIFY_CHAT_ID;
    if (chatIdRaw) {
      const chatId = parseChatId(chatIdRaw);
      if (chatId !== null) notify = (text) => sendTelegram(chatId, text);
      else console.error('  Boot check: HEIMDALL_NOTIFY_CHAT_ID is not a valid integer — Telegram disabled');
    } else {
      console.log('  Boot check: HEIMDALL_NOTIFY_CHAT_ID not set — Telegram disabled');
    }

    const summary = await performBootCheck(db, timestamp, { notify, services: startupRegistry.services });
    if (summary.alerted) {
      console.log(
        `  Boot check: ${summary.down.length}/${summary.checked} DOWN — ` +
        `${summary.down.map((d) => d.name).join(', ')}${summary.notified ? ' (alerted)' : ''}`
      );
    } else {
      console.log(`  Boot check: all ${summary.checked} services healthy`);
    }
  } catch (err) {
    console.error('  Boot check error:', (err && err.message) || err);
  }

  db.close();
  console.log(`[${new Date().toISOString()}] Boot check complete`);
}

// Only run when invoked as the entrypoint (node src/boot-check.js) — not when required by tests.
if (require.main === module) {
  run().catch((err) => {
    console.error('Boot check fatal error:', err);
    process.exit(1);
  });
}

module.exports = {
  COLLECTOR_WATCHDOG_ALERT_TITLE,
  COLLECTOR_WATCHDOG_MAX_AGE_MS,
  collectorHealthEvidence,
  reconcileCollectorWatchdog,
  selectBootServices,
  buildAlertMessage,
  probeUrl,
  probeServiceWithRetry,
  performBootCheck,
  run,
};
