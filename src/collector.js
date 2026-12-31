'use strict';

const path = require('path');
const os = require('os');
const { openDatabase, insertMetrics, getLastCollectionTime, saveProcessSnapshot } = require('./db');
const { execSync } = require('child_process');
const { collectLocalMetrics, parseSSHOutput, collectRemoteViaSSH, ping, checkInternetConnectivity, collectNetworkQuality, computeCpuBusyPct, CPU_TICK_FIELDS } = require('./metrics');
const { STATES, recordState, getState, syncNasAlert } = require('./nas-state');
const { readHuginTasks, detectTaskChanges, readHuginHeartbeat, getTimeoutCalibration } = require('./hugin');
const { collectServiceDrift } = require('./drift');
const { refreshTimerSnapshots } = require('./timer-snapshots');
const { logEvent, detectSSHLogins, detectServiceRestarts, checkThresholds, checkTempRateOfChange, detectReboot } = require('./events');
const { checkBackupStaleness, createAlert, resolveAlert } = require('./alerts');
const { loadBackupDefinitions } = require('./backup-config');
const { collectMicrosoftMcpHealth } = require('./microsoft-mcp');
const { collectMcpHealth } = require('./mcp-probe');
const { collectInferenceHealth } = require('./inference');
const { collectTicketSystemHealth } = require('./ticket-system');
const {
  JOURNEY_SPECS, runMuninReadJourney, runMimirMetadataJourney, evaluateJourneyAlerts,
} = require('./synthetic-journeys');
const { syncAlertsToMunin } = require('./munin-sync');
const { checkAndHeal } = require('./self-heal');
const { loadServicesWithMeta } = require('./config/services');
const { assertSafeStartupTargets, storageSshHost } = require('./config/live-config');
const { buildRestartMetricRows } = require('./restart-evidence');
const { loadCodeHealthRuntimeConfig } = require('./code-health/runtime-config');
const { runCodeHealthCollection } = require('./code-health/runtime');
const {
  REQUIRED_COLLECTOR_PROBES,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_DURATION_MS,
  COLLECTOR_PROBE_CONTRACT,
  classifyProbePayload,
  classifyRemoteProbePayload,
  validateCollectorCycle,
} = require('./collector-cycle');

const NAS_IP = storageSshHost();
const SSH_KEY = process.env.HEIMDALL_STORAGE_SSH_KEY;
const COLLECTOR_ALERT_TITLE = 'Collector stopped or unhealthy';

function configuredDuration(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Derive a cpu_busy_pct metric row from this cycle's CPU ticks vs. the previous
// cycle's stored ticks. Returns null if either snapshot is incomplete (e.g. the
// very first cycle). Must be called BEFORE the current ticks are inserted, so
// the DB's latest tick row is genuinely the previous cycle.
function deriveCpuBusyRow(db, host, curFlat, timestamp) {
  const cur = {};
  for (const f of CPU_TICK_FIELDS) {
    if (curFlat[f] == null) return null;
    cur[f] = curFlat[f];
  }
  const prev = {};
  for (const f of CPU_TICK_FIELDS) {
    const r = db.prepare(
      'SELECT value FROM metrics WHERE host = ? AND metric = ? AND value IS NOT NULL ORDER BY timestamp DESC LIMIT 1'
    ).get(host, f);
    if (!r) return null;
    prev[f] = r.value;
  }
  const busy = computeCpuBusyPct(prev, cur);
  if (busy == null) return null;
  return { timestamp, host, metric: 'cpu_busy_pct', value: busy, unit: 'percent', metadata: null };
}

function collectNasMetrics(db, {
  timestamp,
  backupDefinitions,
  recordProbe,
  setLastError,
  nasIp = NAS_IP,
  sshKey = SSH_KEY,
  deps = {},
}) {
  const pingFn = deps.ping || ping;
  const collectSSH = deps.collectRemoteViaSSH || collectRemoteViaSSH;
  const parseSSH = deps.parseSSHOutput || parseSSHOutput;
  const classifyRemote = deps.classifyRemoteProbePayload || classifyRemoteProbePayload;
  const recordNasState = deps.recordState || recordState;
  const getNasState = deps.getState || getState;
  const syncAlert = deps.syncNasAlert || syncNasAlert;
  const log = deps.log || console.log;
  const logError = deps.logError || console.error;
  const logEvt = deps.logEvent || logEvent;
  const insertMetricRows = deps.insertMetrics || insertMetrics;
  const checkThresholdsFn = deps.checkThresholds || checkThresholds;
  const checkTempRocFn = deps.checkTempRateOfChange || checkTempRateOfChange;
  const detectRebootFn = deps.detectReboot || detectReboot;
  const checkBackupStalenessFn = deps.checkBackupStaleness || checkBackupStaleness;
  const nowMs = deps.nowMs || (() => Date.now());

  try {
    const pingOk = pingFn(nasIp, 3);

    if (!pingOk) {
      recordProbe('nas', { status: 'failure', observedAt: nowMs() });
      setLastError('nas: ping failed');
      recordNasState(db, STATES.UNREACHABLE);
      syncAlert(db, STATES.UNREACHABLE);
      logEvt(db, 'nas', 'system', 'critical', 'NAS host unreachable (ping failed)', null, 'collector');
      log('  NAS: unreachable (ping failed)');
    } else {
      let sshOutput;
      let parsed;
      let sshCollected = false;
      try {
        sshOutput = collectSSH(sshKey, nasIp);
        parsed = parseSSH(sshOutput);
        sshCollected = true;
      } catch (sshErr) {
        recordProbe('nas', { status: 'failure', observedAt: nowMs() });
        setLastError(`nas: ${sshErr.message}`);
        recordNasState(db, STATES.SSH_BROKEN, sshErr.message);
        syncAlert(db, STATES.SSH_BROKEN, sshErr.message);
        logEvt(db, 'nas', 'system', 'error',
          'NAS reachable but SSH collection failed', sshErr.message, 'collector');
        log('  NAS: SSH broken -', sshErr.message);
      }

      if (sshCollected) {
        const nasEvidence = classifyRemote(sshOutput, parsed, nowMs());
        const rows = [];
        let failures = 0;
        let total = 0;
        for (const [metric, data] of Object.entries(parsed)) {
          total++;
          if (data.value != null || data.metadata) {
            rows.push({
              timestamp,
              host: 'nas',
              metric,
              value: data.value,
              unit: data.unit,
              metadata: data.metadata || null,
            });
          } else if (data.unit !== 'text') {
            failures++;
          }
        }

        // A syntactically complete response with one or more failed probes is
        // still partial evidence. Keep the existing NAS state detail, but also
        // make the cycle health fail closed.
        if (nasEvidence.status === 'success' && failures > 0) {
          nasEvidence.status = failures >= total ? 'failure' : 'partial';
          nasEvidence.missing = [`remote probes (${failures} failed)`];
        }
        recordProbe('nas', nasEvidence);
        const nasIssues = [
          ...(nasEvidence.missing || []),
          ...(nasEvidence.malformed || []),
        ];
        if (nasEvidence.status !== 'success') {
          setLastError(`nas: ${nasEvidence.status}${nasIssues.length ? ` (${nasIssues.join(', ')})` : ''}`);
        }

        // Derive CPU-busy % from this cycle's ticks vs. the previous cycle (before insert)
        const nasTickFlat = {};
        for (const [k, v] of Object.entries(parsed)) { nasTickFlat[k] = v.value; }
        const nasBusyRow = deriveCpuBusyRow(db, 'nas', nasTickFlat, timestamp);
        if (nasBusyRow) rows.push(nasBusyRow);

        if (rows.length > 0) insertMetricRows(db, rows);

        if (nasEvidence.status === 'success' && failures === 0 && total > 0) {
          // Log recovery event if transitioning from broken state
          const prevState = getNasState(db);
          if (prevState.state === STATES.SSH_BROKEN || prevState.state === STATES.UNREACHABLE) {
            logEvt(db, 'nas', 'system', 'info', 'NAS connection recovered',
              `Previous state: ${prevState.state}`, 'collector');
          }
          recordNasState(db, STATES.HEALTHY);
          syncAlert(db, STATES.HEALTHY);
          log(`  NAS: ${rows.length} metrics collected (healthy)`);
        } else if (total === 0 || failures >= total) {
          recordNasState(db, STATES.DEGRADED, 'All probes failed');
          syncAlert(db, STATES.DEGRADED, 'All probes failed', { noData: true });
          logEvt(db, 'nas', 'system', 'error',
            'NAS SSH succeeded but all probes failed', null, 'collector');
          log('  NAS: degraded (all probes failed)');
        } else {
          const prevNasState = getNasState(db);
          const detail = nasIssues.length
            ? `${nasEvidence.status}: ${nasIssues.join(', ')}`
            : `${failures} probes failed`;
          recordNasState(db, STATES.DEGRADED, detail);
          syncAlert(db, STATES.DEGRADED);
          if (prevNasState.state !== STATES.DEGRADED || prevNasState.detail !== detail) {
            logEvt(db, 'nas', 'system', 'warning',
              `NAS degraded: ${failures} probes failed`, detail, 'collector');
          }
          log(`  NAS: degraded (${failures} probes failed${nasIssues.length ? `; ${detail}` : ''})`);
        }

        // Isolate post-insert checks so a throw here cannot overwrite the
        // already-recorded NAS probe evidence, state, or collectorLastError.
        try {
          // Check NAS thresholds
          const nasFlat = {};
          for (const [k, v] of Object.entries(parsed)) { nasFlat[k] = v.value; }
          checkThresholdsFn(db, 'nas', nasFlat);
          checkTempRocFn(db, 'nas', nasFlat.cpu_temp);

          // Detect NAS reboot
          const prevNasUptime = db.prepare(
            "SELECT value FROM metrics WHERE host = 'nas' AND metric = 'uptime' AND timestamp < ? ORDER BY timestamp DESC LIMIT 1"
          ).get(timestamp);
          if (prevNasUptime) {
            detectRebootFn(db, 'nas', nasFlat.uptime, prevNasUptime.value);
          }

          // Check backup staleness and create events (Issue 3 + Issue 8)
          if (parsed.tm_last_backup?.value) {
            const tmTimestamp = new Date(parsed.tm_last_backup.value * 1000).toISOString();
            checkBackupStalenessFn(db, 'TM Backup', tmTimestamp, backupDefinitions);

            // Detect fresh TM backup (event)
            const prevTm = db.prepare(
              "SELECT value FROM metrics WHERE host = 'nas' AND metric = 'tm_last_backup' AND timestamp < ? ORDER BY timestamp DESC LIMIT 1"
            ).get(timestamp);
            if (prevTm && prevTm.value !== parsed.tm_last_backup.value) {
              logEvt(db, 'nas', 'backup', 'info', 'TM backup detected',
                `New backup at ${tmTimestamp}`, 'collector');
            }
          }

          if (parsed.munin_backup_latest?.metadata?.filename) {
            const filename = parsed.munin_backup_latest.metadata.filename;
            const match = filename.match(/(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})/);
            if (match) {
              checkBackupStalenessFn(db, 'Munin DB', `${match[1]}T${match[2]}:${match[3]}:00Z`, backupDefinitions);
            } else {
              const dateOnly = filename.match(/(\d{4}-\d{2}-\d{2})/);
              if (dateOnly) {
                checkBackupStalenessFn(db, 'Munin DB', dateOnly[1] + 'T00:00:00Z', backupDefinitions);
              }
            }
            // Detect new munin backup
            const prevMunin = db.prepare(
              "SELECT metadata FROM metrics WHERE host = 'nas' AND metric = 'munin_backup_latest' AND timestamp < ? ORDER BY timestamp DESC LIMIT 1"
            ).get(timestamp);
            if (prevMunin) {
              let prevMeta = {};
              try { prevMeta = JSON.parse(prevMunin.metadata || '{}'); } catch { /* ok */ }
              if (prevMeta.filename !== filename) {
                logEvt(db, 'nas', 'backup', 'info', 'Munin backup completed',
                  `New backup: ${filename}`, 'collector');
              }
            }
          }

          if (parsed.mimir_sync_latest?.value) {
            const syncTimestamp = new Date(parsed.mimir_sync_latest.value * 1000).toISOString();
            checkBackupStalenessFn(db, 'Mímir Sync', syncTimestamp, backupDefinitions);
          }

          if (parsed.mimir_backup_last?.metadata?.line) {
            const line = parsed.mimir_backup_last.metadata.line;
            const match = line.match(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2})/);
            if (match) {
              checkBackupStalenessFn(db, 'Mímir Backup', match[1].replace(' ', 'T') + ':00Z', backupDefinitions);
            }
          }
        } catch (postErr) {
          logError('  NAS post-collection checks failed:', postErr.message);
        }
      }
    }
  } catch (err) {
    recordProbe('nas', { status: 'failure', observedAt: nowMs() });
    logError('  NAS collection error:', err.message);
    logEvt(db, 'nas', 'system', 'error', 'NAS collection error', err.message, 'collector');
    setLastError(`nas: ${err.message}`);
  }
}

async function runReliabilityJourneys(db, deps = {}) {
  const insertJourney = deps.insertSyntheticJourney || require('./db').insertSyntheticJourney;
  const muninJourney = deps.runMuninReadJourney || runMuninReadJourney;
  const mimirJourney = deps.runMimirMetadataJourney || runMimirMetadataJourney;
  const evalAlerts = deps.evaluateJourneyAlerts || evaluateJourneyAlerts;
  const journeyIds = deps.journeyIds || Object.keys(JOURNEY_SPECS);
  const version = deps.version || `heimdall@${require('../package.json').version}`;
  const env = deps.env || process.env;
  const log = deps.log || console.log;
  const logError = deps.logError || console.error;

  const probes = [
    ['heimdall-munin-read', () => muninJourney({ apiKey: env.MUNIN_API_KEY, version })],
    ['heimdall-mimir-metadata', () => mimirJourney({ baseUrl: env.MIMIR_BASE_URL, apiKey: env.MIMIR_API_KEY, version })],
  ];
  const summaries = await Promise.all(probes.map(async ([journeyId, runProbe]) => {
    try {
      const result = await runProbe();
      insertJourney(db, result);
      return `${result.journey_id}=${result.outcome}`;
    } catch (err) {
      logError(`  Reliability journey probe failed (${journeyId}):`, err.message);
      return `${journeyId}=error`;
    }
  }));
  for (const journeyId of journeyIds) {
    try {
      evalAlerts(db, journeyId);
    } catch (err) {
      logError(`  Reliability journey alert evaluation failed (${journeyId}):`, err.message);
    }
  }
  log(`  Reliability journeys: ${summaries.join(' ')}`);
  return summaries;
}

async function run() {
  const startupRegistry = loadServicesWithMeta();
  // NAS ping/SSH is a collector-owned direct probe, not a service-overlay
  // entry. Include it explicitly so an omitted production env cannot revive
  // the RFC 5737 demonstration fallback.
  assertSafeStartupTargets([
    ...startupRegistry.services,
    { name: 'collector-storage', ssh_host: NAS_IP },
    { name: 'synthetic-mimir', health_url: process.env.MIMIR_BASE_URL },
    { name: 'ticket-system', health_url: process.env.TICKET_GATEWAY_HEALTH_URL },
  ]);
  const db = openDatabase();
  // Fail before collecting partial data if a source lacks an explicit cadence.
  const backupDefinitions = loadBackupDefinitions();
  const timestamp = new Date().toISOString();
  const cycleStartMs = Date.now();
  // Collection health is fail-closed. A cycle is successful only after the
  // required local and NAS probes have both supplied fresh, complete evidence.
  const cycleProbes = new Map();
  const probeContracts = new Map(COLLECTOR_PROBE_CONTRACT.map((contract) => [contract.name, contract]));
  const recordProbe = (name, evidence) => {
    const contract = probeContracts.get(name);
    const observedAt = evidence.observedAt ?? Date.now();
    cycleProbes.set(name, {
      name,
      expected: contract?.expected,
      expectedSections: contract?.expectedSections,
      deadlineAt: contract ? cycleStartMs + contract.deadlineMs : undefined,
      ...evidence,
      observedAt,
    });
  };
  // The collector is a systemd oneshot, so frozen-evidence detection must
  // survive process restarts. Read only the prior cycle's probe stamps before
  // publishing this cycle's health rows below.
  const previousProbeEvidence = new Map();
  for (const name of REQUIRED_COLLECTOR_PROBES) {
    const probeHost = name === 'nas' ? 'nas' : 'control-node';
    const row = db.prepare(
      'SELECT metadata FROM metrics WHERE host = ? AND metric = ? ORDER BY timestamp DESC LIMIT 1'
    ).get(probeHost, `collector_probe_${name}`);
    if (row?.metadata) {
      try { previousProbeEvidence.set(name, JSON.parse(row.metadata)); } catch { /* ignore malformed history */ }
    }
  }
  const prevCollectorRunRow = db.prepare(
    "SELECT timestamp FROM metrics WHERE host = 'control-node' AND metric = 'collector_last_run' ORDER BY timestamp DESC LIMIT 1"
  ).get();
  const prevCollectorRunMs = prevCollectorRunRow ? Date.parse(prevCollectorRunRow.timestamp) : NaN;
  let collectorSuccess; // assigned only after cycle evidence validation
  let collectorLastError = null;

  console.log(`[${timestamp}] Starting collection cycle`);

  // 0. Internet connectivity check
  try {
    const internetOk = checkInternetConnectivity();
    insertMetrics(db, [{
      timestamp, host: 'control-node', metric: 'internet_ok',
      value: internetOk ? 1 : 0, unit: 'boolean', metadata: null,
    }]);
    if (!internetOk) {
      logEvent(db, 'control-node', 'system', 'warning', 'Internet unreachable', null, 'collector');
    }
  } catch (err) {
    console.error('  Internet check failed:', err.message);
  }

  // 0b. Network quality probes (latency + packet loss)
  try {
    const netQuality = collectNetworkQuality(NAS_IP);
    const nqRows = [];
    for (const [metric, data] of Object.entries(netQuality)) {
      if (data.value != null) {
        nqRows.push({ timestamp, host: 'control-node', metric, value: data.value, unit: data.unit, metadata: null });
      }
    }
    if (nqRows.length > 0) insertMetrics(db, nqRows);
    console.log(`  Network quality: ${nqRows.length} metrics`);
  } catch (err) {
    console.error('  Network quality probes failed:', err.message);
  }

  // 1. Collect local metrics
  let localMetrics;
  try {
    localMetrics = collectLocalMetrics();
    const localEvidence = classifyProbePayload(
      localMetrics?.metrics,
      probeContracts.get('local').expected,
      localMetrics?.timestamp
    );
    recordProbe('local', localEvidence);
    if (localEvidence.status !== 'success') {
      collectorLastError = `local: ${localEvidence.status}${localEvidence.missing ? ` (${localEvidence.missing.join(', ')})` : ''}`;
    }
    const rows = [];
    for (const [metric, data] of Object.entries(localMetrics.metrics)) {
      if (data.value != null) {
        rows.push({
          timestamp: localMetrics.timestamp,
          host: 'control-node',
          metric,
          value: data.value,
          unit: data.unit,
          metadata: data.metadata || null,
        });
      }
    }
    // Derive CPU-busy % from this cycle's ticks vs. the previous cycle (before insert)
    const localFlat = {};
    for (const [k, v] of Object.entries(localMetrics.metrics)) { localFlat[k] = v.value; }
    const localBusyRow = deriveCpuBusyRow(db, 'control-node', localFlat, localMetrics.timestamp);
    if (localBusyRow) rows.push(localBusyRow);
    if (rows.length > 0) insertMetrics(db, rows);
    console.log(`  Local: ${rows.length} metrics collected`);

    // Check thresholds
    const metricsFlat = {};
    for (const [k, v] of Object.entries(localMetrics.metrics)) { metricsFlat[k] = v.value; }
    checkThresholds(db, 'control-node', metricsFlat);
    checkTempRateOfChange(db, 'control-node', metricsFlat.cpu_temp);

    // Optional reverse-proxy liveness alert. It is disabled by default because
    // Heimdall does not require or assume any particular public ingress.
    if (/^(1|true)$/i.test(process.env.HEIMDALL_MONITOR_CLOUDFLARED || '')) {
      const tunnelTitle = 'Cloudflare Tunnel down';
      if (metricsFlat.cloudflared_active === 0) {
        const { createAlert } = require('./alerts');
        createAlert(db, 'control-node', 'system', 'critical', tunnelTitle, 'Configured cloudflared service is not active');
      } else {
        const { resolveAlert } = require('./alerts');
        resolveAlert(db, 'control-node', tunnelTitle);
      }
    }

    // Under-voltage alert
    const uvTitle = 'Under-voltage detected on control-node';
    if (metricsFlat.under_voltage === 1) {
      const { createAlert } = require('./alerts');
      createAlert(db, 'control-node', 'system', 'critical', uvTitle, 'Check power supply — inadequate power can cause instability');
      logEvent(db, 'control-node', 'system', 'critical', uvTitle, null, 'collector');
    } else if (metricsFlat.under_voltage === 0) {
      const { resolveAlert } = require('./alerts');
      resolveAlert(db, 'control-node', uvTitle);
    }

    // Detect reboot
    const prevUptime = db.prepare(
      "SELECT value FROM metrics WHERE host = 'control-node' AND metric = 'uptime' AND timestamp < ? ORDER BY timestamp DESC LIMIT 1"
    ).get(localMetrics.timestamp);
    if (prevUptime) {
      detectReboot(db, 'control-node', metricsFlat.uptime, prevUptime.value);
    }
  } catch (err) {
    console.error('  Local collection failed:', err.message);
    logEvent(db, 'control-node', 'system', 'error', 'Local collection failed', err.message, 'collector');
    collectorLastError = `local: ${err.message}`;
    recordProbe('local', { status: 'failure', observedAt: Date.now() });
  }

  // 1b. Collect top processes
  try {
    function parsePs(output) {
      const lines = output.trim().split('\n').slice(1); // skip header
      return lines.map(line => {
        const parts = line.trim().split(/\s+/);
        return {
          user: parts[0],
          pid: parseInt(parts[1]),
          cpu: parseFloat(parts[2]),
          mem: parseFloat(parts[3]),
          command: parts.slice(10).join(' ').slice(0, 80),
        };
      }).filter(p => p.pid);
    }
    const psCpu = execSync('ps aux --sort=-%cpu | head -6', { encoding: 'utf8', timeout: 5000 });
    const psMem = execSync('ps aux --sort=-%mem | head -6', { encoding: 'utf8', timeout: 5000 });
    saveProcessSnapshot(db, 'control-node', 'cpu', parsePs(psCpu));
    saveProcessSnapshot(db, 'control-node', 'mem', parsePs(psMem));
    console.log('  Processes: snapshot saved');
  } catch (err) {
    console.error('  Process collection failed:', err.message);
  }

  // 2. Collect remote metrics (NAS)
  collectNasMetrics(db, {
    timestamp,
    backupDefinitions,
    recordProbe,
    setLastError: (msg) => { collectorLastError = msg; },
  });

  // 2b. Collect Munin DB stats
  try {
    const muninDbPath = path.join(os.homedir(), '.munin-memory', 'memory.db');
    const muninStat = require('fs').statSync(muninDbPath);
    const muninDb = require('better-sqlite3')(muninDbPath, { readonly: true, fileMustExist: true });
    try {
      const entryCount = muninDb.prepare('SELECT COUNT(*) as c FROM entries').get().c;
      insertMetrics(db, [
        { timestamp, host: 'control-node', metric: 'munin_db_size', value: muninStat.size, unit: 'bytes', metadata: null },
        { timestamp, host: 'control-node', metric: 'munin_entry_count', value: entryCount, unit: 'count', metadata: null },
      ]);
      console.log(`  Munin DB: ${entryCount} entries, ${(muninStat.size / 1024).toFixed(0)} KB`);
    } finally {
      muninDb.close();
    }
  } catch (err) {
    console.error('  Munin DB stats failed:', err.message);
  }

  // 2c. MCP transport health probe
  try {
    const mcpResult = await collectMcpHealth(db, timestamp);
    console.log(`  MCP probe: healthy=${mcpResult.healthy} latency=${mcpResult.latency_ms}ms${mcpResult.error ? ' error=' + mcpResult.error : ''}`);
  } catch (err) {
    console.error('  MCP probe failed:', err.message);
  }

  // 2d. M5 inference-gateway health + capability-ledger summary.
  // Reads HOMESERVER_GATEWAY_URL (M5 Tailscale URL, e.g. http://192.0.2.30:8080) and
  // HOMESERVER_GATEWAY_API_KEY (owner Bearer — needed for /ledger; healthz is public).
  // Both must be set in ~/.heimdall/env on the Pi. When unset/unreachable the card shows
  // "down" and the alert fires after two consecutive down probes (streak from DB).
  try {
    const infResult = await collectInferenceHealth(db, timestamp);
    console.log(`  M5 inference: healthy=${infResult.healthy} latency=${infResult.latency_ms}ms${infResult.error ? ' error=' + infResult.error : ''}`);
  } catch (err) {
    console.error('  M5 inference probe failed:', err.message);
  }

  // 2d-2. Ticket system (Plane + ticket-gateway on the M5), GRIM-245. Polls the
  // gateway's unauthenticated /health (TICKET_GATEWAY_HEALTH_URL); skipped when unset.
  try {
    const tsResult = await collectTicketSystemHealth(db, timestamp);
    if (tsResult.configured) {
      console.log(`  Ticket system: gateway=${tsResult.gateway_healthy} plane=${tsResult.plane_healthy} latency=${tsResult.latency_ms}ms${tsResult.error ? ' error=' + tsResult.error : ''}`);
    }
  } catch (err) {
    console.error('  Ticket system probe failed:', err.message);
  }

  // 2e. Fixed content-free read journeys. These use only a reserved missing
  // sentinel and never persist response bodies, filenames, prompts, or task
  // data. Producer-owned Hugin/gateway journeys arrive over the dedicated
  // ingest and are evaluated here without Heimdall impersonating those clients.
  try {
    await runReliabilityJourneys(db);
  } catch (err) {
    console.error('  Reliability journey cycle failed:', err.message);
  }

  // 3. Collect Hugin tasks
  let huginPendingCount = null;
  try {
    const tasks = readHuginTasks();
    huginPendingCount = tasks.filter(t => t.status === 'pending').length;
    const taskEvents = detectTaskChanges(db, tasks);
    for (const evt of taskEvents) {
      logEvent(db, 'control-node', evt.category, evt.severity, evt.title, evt.detail, evt.source);
    }
    console.log(`  Hugin: ${tasks.length} tasks read, ${taskEvents.length} new events`);

    // 3a. Send Telegram notifications for completed/failed tasks (via ratatoskr)
    try {
      const { sendTaskNotifications } = require('./notify');
      const notifyResult = await sendTaskNotifications(db);
      if (!notifyResult.skipped) {
        console.log(`  Notifications: ${notifyResult.sent} sent, ${notifyResult.failed} failed`);
      }
    } catch (notifyErr) {
      console.error('  Task notification check failed:', notifyErr.message);
    }
  } catch (err) {
    console.error('  Hugin task collection failed:', err.message);
  }

  // 3b. Hugin dispatcher heartbeat (HEIM-78: contract-aligned liveness + queued-work attention)
  try {
    const { readHuginHeartbeatEntry } = require('./hugin');
    const { assessWorkerLiveness, parsePollIntervalMs } = require('./hugin-liveness');
    const { createAlert, resolveAlert } = require('./alerts');
    const heartbeat = readHuginHeartbeat();
    const heartbeatEntry = readHuginHeartbeatEntry();
    const alertTitle = 'Hugin dispatcher may be down';
    const pollIntervalMs = parsePollIntervalMs(process.env.HUGIN_POLL_INTERVAL_MS);
    const liveness = assessWorkerLiveness({
      heartbeat: heartbeatEntry,
      now: Date.now(),
      pollIntervalMs,
      pendingCount: huginPendingCount,
    });

    if (heartbeat && heartbeat.status !== 'unknown') {
      insertMetrics(db, [
        { timestamp, host: 'control-node', metric: 'hugin_heartbeat_age_ms', value: heartbeat.freshness_ms, unit: 'ms', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_queue_depth', value: heartbeat.queue_depth, unit: 'count', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_uptime_s', value: heartbeat.uptime_s, unit: 'seconds', metadata: null },
      ]);
    }

    if (liveness.state === 'unknown') {
      // Read failure: neither raise a false absent alert nor resolve an active one.
      console.log(`  Hugin heartbeat: unknown (${liveness.reason})`);
    } else if (liveness.attention) {
      const queueText = huginPendingCount === null ? 'pending queue unknown' : `${huginPendingCount} pending task(s)`;
      const detail = `Hugin worker state=${liveness.state} (threshold ${Math.round(liveness.thresholdMs / 1000)}s): last poll ${liveness.polledAt || 'never'} (${queueText})`;
      createAlert(db, 'control-node', 'task', 'warning', alertTitle, detail);
      console.log(`  Hugin heartbeat: ${liveness.state} (attention=true, threshold=${liveness.thresholdMs}ms)`);
    } else {
      resolveAlert(db, 'control-node', alertTitle);
      console.log(`  Hugin heartbeat: ${liveness.state} (attention=false${liveness.ageMs != null ? `, ${Math.round(liveness.ageMs / 1000)}s ago` : ''})`);
    }
  } catch (err) {
    console.error('  Hugin heartbeat collection failed:', err.message);
  }

  // 3c. Timeout calibration metrics
  try {
    const cal = getTimeoutCalibration(30);
    if (cal && cal.sampleSize > 0) {
      insertMetrics(db, [
        { timestamp, host: 'control-node', metric: 'hugin_timeout_sample_size', value: cal.sampleSize, unit: 'count', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_timeout_ratio_avg', value: cal.timeoutRatio, unit: 'ratio', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_timeout_over_utilized', value: cal.overUtilized, unit: 'count', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_timeout_under_utilized', value: cal.underUtilized, unit: 'count', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_timeout_timed_out', value: cal.timedOut, unit: 'count', metadata: null },
        { timestamp, host: 'control-node', metric: 'hugin_median_duration_s', value: cal.medianDurationS, unit: 'seconds', metadata: null },
      ]);
      console.log(`  Hugin calibration: ${cal.sampleSize} tasks, ${cal.overUtilized} over-utilized, ${cal.underUtilized} under-utilized, median ${cal.medianDurationS}s`);
    } else {
      console.log('  Hugin calibration: no data');
    }
  } catch (err) {
    console.error('  Hugin calibration failed:', err.message);
  }

  // 4. Collect deploy drift + service restart counts
  try {
    // Fold alerts still keyed to a retired host identity onto the canonical one
    // BEFORE evaluating, or the evaluator's resolve can never match them.
    try {
      const { reconcileAlertHosts } = require('./alert-reaper');
      const { loadConfig } = require('./config/services');
      const { loadHostAliases } = require('./host-identity');
      const rec = reconcileAlertHosts(db, loadHostAliases(loadConfig()));
      if (rec.migrated || rec.merged) {
        console.log(`  Alert host reconcile: ${rec.migrated} re-hosted, ${rec.merged} merged`);
      }
    } catch (err) {
      console.error('  Alert host reconcile failed:', err.message);
    }

    const driftResults = await collectServiceDrift(db);
    const drifting = driftResults.filter(s => s.drift_state === 'drift');
    const unmeasurable = driftResults.filter(s => s.drift_state === 'unknown');
    console.log(`  Drift: ${driftResults.length} services checked, ${drifting.length} behind, ${unmeasurable.length} not measurable`);

    // Deploy drift is a property of a repo CHECKOUT on a host, not of each
    // systemd unit reading from it, and an uninterpretable comparison is an
    // instrumentation failure rather than drift. Both rules live in drift-alerts.js.
    const { evaluateDriftAlerts } = require('./drift-alerts');
    const driftAlerts = evaluateDriftAlerts(db, driftResults);
    if (driftAlerts.fired.length) {
      console.log(`  Drift alerts: ${driftAlerts.fired.map(f => `${f.repo} (${f.units.join(', ')})`).join('; ')}`);
    }
    for (const u of driftAlerts.unknown) {
      // Reported, never alerted: a number nobody can interpret must not page anyone.
      console.log(`  Drift not measurable for ${u.service}: ${u.reason}`);
    }

    // A scheduled job that could not run is exactly what should reach the owner,
    // and it had no path to an alert at all before this (the alert engine only
    // evaluates descriptor rules, which config-only timers do not have).
    const { evaluateTimerAlerts } = require('./timer-alerts');
    const timerAlerts = evaluateTimerAlerts(db, driftResults);
    if (timerAlerts.failed.length) {
      console.log(`  Timer failures: ${timerAlerts.failed.map(f => `${f.service} (${f.outcome})`).join(', ')}`);
    }
    if (timerAlerts.findings.length) {
      // Findings are a RESULT, not a failure — reported, not alerted.
      console.log(`  Timer findings: ${timerAlerts.findings.map(f => `${f.service}${f.count != null ? ` (${f.count})` : ''}`).join(', ')}`);
    }

    // Cache restart counts as metrics (avoid journalctl in request handlers)
    const { loadServiceRegistry, getServiceRestartCount } = require('./drift');
    const registry = loadServiceRegistry();

    // collectServiceDrift above has just persisted each timer's timer_* rows.
    // Refresh their config-only snapshots now, in this collector cycle, rather
    // than letting the dashboard's independent discovery interval read stale
    // rows for up to another cycle (#26).
    const timerSnapshots = await refreshTimerSnapshots(db, registry);
    if (timerSnapshots.length) console.log(`  Timer snapshots: ${timerSnapshots.length} refreshed`);

    // Remote services stay excluded here until Heimdall has host-correct
    // restart evidence for their actual target host.
    const restartRows = buildRestartMetricRows({
      timestamp,
      services: registry,
      getRestartCount: getServiceRestartCount,
    });
    if (restartRows.length > 0) insertMetrics(db, restartRows);
    console.log(`  Restarts: ${restartRows.length} services checked`);
  } catch (err) {
    console.error('  Drift collection failed:', err.message);
  }

  // 5. Collect Skuld briefing status
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch('http://localhost:3040/health', { signal: controller.signal });
    clearTimeout(timeout);
    const health = await resp.json();
    const skuldRows = [];
    if (health.briefingDate) {
      skuldRows.push({
        timestamp, host: 'control-node',
        metric: 'skuld_briefing_date', value: 0,
        unit: 'date', metadata: health.briefingDate,
      });
    }
    skuldRows.push({
      timestamp, host: 'control-node',
      metric: 'skuld_has_briefing', value: health.hasBriefing ? 1 : 0,
      unit: 'bool', metadata: null,
    });
    if (skuldRows.length > 0) insertMetrics(db, skuldRows);
    console.log(`  Skuld: briefing=${health.hasBriefing}, date=${health.briefingDate || 'none'}`);
  } catch (err) {
    console.log(`  Skuld: unreachable (${err.message})`);
  }

  // 6. Detect system events — use last collection time to avoid gaps/overlaps (Issue 4)
  try {
    const lastCollection = getLastCollectionTime(db, 'control-node');
    // Default to 6 minutes ago if no previous collection (slightly wider than 5min interval)
    const since = lastCollection
      ? new Date(new Date(lastCollection).getTime() - 10000).toISOString() // 10s overlap for safety
      : new Date(Date.now() - 360000).toISOString();

    const sshEvents = detectSSHLogins(since);
    const restartEvents = detectServiceRestarts(since);

    for (const evt of [...sshEvents, ...restartEvents]) {
      // Deduplicate by checking if event with same title exists in the window
      const existing = db.prepare(
        "SELECT id FROM events WHERE title = ? AND detail = ? AND timestamp > ? LIMIT 1"
      ).get(evt.title, evt.detail, since);
      if (!existing) {
        logEvent(db, 'control-node', evt.category, evt.severity, evt.title, evt.detail, 'journald');
      }
    }
    if (sshEvents.length || restartEvents.length) {
      console.log(`  Events: ${sshEvents.length} SSH, ${restartEvents.length} service restarts`);
    }
  } catch (err) {
    console.error('  Event detection failed:', err.message);
  }

  // 6. Microsoft MCP token health (from synced health file)
  try {
    const prevMcp = db.prepare(
      "SELECT value FROM metrics WHERE host = 'control-node' AND metric = 'microsoft_mcp_token_healthy' ORDER BY timestamp DESC LIMIT 1"
    ).get();
    const mcpHealth = collectMicrosoftMcpHealth();
    insertMetrics(db, [{
      timestamp, host: 'control-node', metric: 'microsoft_mcp_token_healthy',
      value: mcpHealth.healthy ? 1 : 0, unit: 'boolean',
      metadata: {
        age_hours: mcpHealth.age_hours,
        accounts: mcpHealth.accounts,
        checked_at: mcpHealth.checked_at,
        ...(mcpHealth.error ? { error: mcpHealth.error } : {}),
      },
    }]);
    if (!mcpHealth.healthy && (!prevMcp || prevMcp.value !== 0)) {
      logEvent(db, 'control-node', 'service', 'warning',
        `Microsoft MCP token unhealthy: ${mcpHealth.error || 'expired or stale'}`,
        null, 'collector');
    }
    console.log(`  Microsoft MCP: healthy=${mcpHealth.healthy} age=${mcpHealth.age_hours}h`);
  } catch (err) {
    console.error('  Microsoft MCP health check failed:', err.message);
  }

  // 7. Self-monitoring: check DB size (state-transition warning only, no per-cycle event spam)
  try {
    const dbPath = process.env.DB_PATH || path.join(os.homedir(), '.heimdall', 'heimdall.db');
    const warnMb = Math.max(50, Number.parseInt(process.env.HEIMDALL_DB_WARN_MB || '500', 10) || 500);
    const stat = require('fs').statSync(dbPath);
    const dbSizeMb = stat.size / 1024 / 1024;
    const prevDbWarn = db.prepare(
      "SELECT value FROM metrics WHERE host = 'control-node' AND metric = 'heimdall_db_size_bytes' ORDER BY timestamp DESC LIMIT 1"
    ).get();
    insertMetrics(db, [{
      timestamp, host: 'control-node', metric: 'heimdall_db_size_bytes',
      value: stat.size, unit: 'bytes', metadata: null,
    }]);
    const warnBytes = warnMb * 1024 * 1024;
    const wasOver = prevDbWarn && prevDbWarn.value > warnBytes;
    if (stat.size > warnBytes && !wasOver) {
      logEvent(db, 'control-node', 'system', 'warning',
        `Heimdall DB exceeds ${warnMb}MB: ${dbSizeMb.toFixed(1)}MB`,
        null, 'collector');
    } else if (stat.size <= warnBytes && wasOver) {
      logEvent(db, 'control-node', 'system', 'info',
        `Heimdall DB back under ${warnMb}MB: ${dbSizeMb.toFixed(1)}MB`,
        null, 'collector');
    }
  } catch { /* ok if db file doesn't exist yet */ }

  // 8. Check disk space guard
  try {
    const localDiskPct = localMetrics?.metrics?.disk_used_pct_sd?.value;
    if (localDiskPct != null && localDiskPct > 90) {
      console.error('  WARNING: SD card >90% full, collection will continue but monitor closely');
      logEvent(db, 'control-node', 'system', 'critical',
        `SD card ${localDiskPct.toFixed(0)}% full`, null, 'collector');
    }
  } catch { /* ok */ }

  // Validate the cycle itself immediately before publishing collector health.
  // No previous successful row is consulted here: recovery can only come from
  // this cycle's new full evidence, never from replayed or stale data.
  const cycleEndMs = Date.now();
  const cycleValidation = validateCollectorCycle(
    {
      startedAt: cycleStartMs,
      completedAt: cycleEndMs,
      probes: [...cycleProbes.values()],
    },
    {
      requiredProbeNames: REQUIRED_COLLECTOR_PROBES,
      probeContract: COLLECTOR_PROBE_CONTRACT,
      maxAgeMs: configuredDuration('HEIMDALL_COLLECTOR_MAX_AGE_MS', DEFAULT_MAX_AGE_MS),
      maxDurationMs: configuredDuration('HEIMDALL_COLLECTOR_MAX_DURATION_MS', DEFAULT_MAX_DURATION_MS),
      now: cycleEndMs,
      previousProbes: previousProbeEvidence,
    }
  );
  collectorSuccess = cycleValidation.valid ? 1 : 0;
  if (!cycleValidation.valid) {
    const reason = cycleValidation.reasons.join('; ');
    collectorLastError = collectorLastError ? `${collectorLastError}; cycle: ${reason}` : `cycle: ${reason}`;
    try {
      logEvent(db, 'control-node', 'system', 'error', 'Collector cycle incomplete', reason, 'collector');
      createAlert(db, 'control-node', 'system', 'critical', COLLECTOR_ALERT_TITLE, reason, {
        dedup_key: 'heimdall:collector-watchdog',
        source: 'collector',
      });
    } catch (err) {
      console.error('  Collector cycle failure alert failed:', err.message);
    }
  } else {
    try { resolveAlert(db, 'control-node', COLLECTOR_ALERT_TITLE); } catch (err) {
      console.error('  Collector cycle recovery alert failed:', err.message);
    }
  }

  // 9. Write collector health metrics
  try {
    const cycleDurationMs = cycleEndMs - cycleStartMs;
    const endTimestamp = new Date(cycleEndMs).toISOString();
    const probeHealthRows = [...cycleProbes.values()].map((probe) => ({
      timestamp: endTimestamp,
      host: probe.name === 'nas' ? 'nas' : 'control-node',
      metric: `collector_probe_${probe.name}`,
      value: probe.status === 'success' ? 1 : 0,
      unit: 'boolean',
      metadata: {
        status: probe.status,
        expected: probe.expected || null,
        expected_sections: probe.expectedSections || null,
        observed_at: probe.observedAt,
        deadline_at: probe.deadlineAt || null,
        ...(probe.fingerprint ? { fingerprint: probe.fingerprint } : {}),
      },
    }));
    insertMetrics(db, [
      { timestamp: endTimestamp, host: 'control-node', metric: 'collector_last_run', value: Math.floor(cycleEndMs / 1000), unit: 'epoch', metadata: null },
      { timestamp: endTimestamp, host: 'control-node', metric: 'collector_run_duration_ms', value: cycleDurationMs, unit: 'ms', metadata: null },
      { timestamp: endTimestamp, host: 'control-node', metric: 'collector_success', value: collectorSuccess, unit: 'boolean', metadata: null },
      { timestamp: endTimestamp, host: 'control-node', metric: 'collector_last_error', value: null, unit: 'text', metadata: collectorLastError ? { error: collectorLastError } : null },
      ...probeHealthRows,
    ]);
    console.log(`  Collector health: duration=${cycleDurationMs}ms success=${collectorSuccess}`);
  } catch (err) {
    console.error('  Collector health metrics failed:', err.message);
  }

  // 9b. Generic declarative alert engine — evaluates declared rules
  // (descriptor.alerts.rules in service_snapshots) against the metrics written
  // above. Replaces the per-probe streak logic formerly in inference.js/mcp-probe.js.
  try {
    // Self-seed the Heimdall-built rule descriptors so alerting works regardless
    // of whether the dashboard server has run/seeded them this boot — the
    // collector is a separate process and must not depend on server ordering.
    const { upsertServiceSnapshot } = require('./db');
    try { upsertServiceSnapshot(db, require('./plugins/inference').m5Snapshot(db)); } catch { /* ignore */ }
    try { upsertServiceSnapshot(db, require('./mcp-probe').mcpSnapshot(db)); } catch { /* ignore */ }
    if (process.env.TICKET_GATEWAY_HEALTH_URL) {
      try { upsertServiceSnapshot(db, require('./ticket-system').ticketSystemSnapshot(db)); } catch { /* ignore */ }
    }
    const { runAlertEngine } = require('./alert-engine');
    const r = runAlertEngine(db);
    if (r.fired.length) console.log(`  Alert engine: firing ${r.fired.length} (${r.fired.join(', ')})`);
  } catch (err) {
    console.error('  Alert engine failed:', err.message);
  }

  // 9b-1. Pushed panels with a declared cadence that went silent (HEIM-117).
  try {
    require('./panel-freshness').checkPanelFreshness(db);
  } catch (err) {
    console.error('  Panel freshness check failed:', err.message);
  }

  // 9b-1b. Fleet OOM-kill counter increases (HEIM-81). Compares fleet pushes
  // since the prior collector run against the last pre-cycle baseline so
  // increases between 30s pushes are not missed by the 5-min collector cadence.
  try {
    const { evaluateOomKillAlerts } = require('./fleet/oom-alerts');
    const maxWindowStartMs = cycleStartMs - 24 * 60 * 60 * 1000;
    const oomSinceMs = Number.isFinite(prevCollectorRunMs)
      ? Math.max(maxWindowStartMs, prevCollectorRunMs)
      : cycleStartMs - 10 * 60 * 1000;
    const oom = evaluateOomKillAlerts(db, { since: new Date(oomSinceMs).toISOString() });
    if (oom.fired.length) {
      console.log(`  OOM alerts: firing ${oom.fired.length} (${oom.fired.map((f) => `${f.hostname}:+${f.delta}`).join(', ')})`);
    }
  } catch (err) {
    console.error('  OOM alert check failed:', err.message);
  }

  // 9b-1c. Fleet systemd restart-loop / failed service & unproxied model-server alerts (HEIM-81).
  try {
    const { evaluateServiceAlerts } = require('./fleet/service-alerts');
    const svcAlerts = evaluateServiceAlerts(db);
    if (svcAlerts.fired.length || svcAlerts.resolved.length) {
      console.log(`  Service alerts: firing ${svcAlerts.fired.length}, resolved ${svcAlerts.resolved.length}`);
    }
  } catch (err) {
    console.error('  Service alert check failed:', err.message);
  }

  // 9b-2. Close alerts nothing can resolve any more. Runs AFTER every evaluator
  // above, so a live condition has already refreshed its observation stamp this
  // cycle and cannot be reaped. This is the class fix for alerts orphaned by a
  // host identity or metric that stopped reporting (src/alert-reaper.js).
  try {
    const { reapStaleAlerts } = require('./alert-reaper');
    const reaped = reapStaleAlerts(db);
    if (reaped.resolved.length) {
      console.log(`  Alert reaper: auto-closed ${reaped.resolved.length} stale alert(s): ${reaped.resolved.map(r => r.title).join(', ')}`);
    }
  } catch (err) {
    console.error('  Alert reaper failed:', err.message);
  }

  // 9c. Deliver newly fired critical alerts through the existing private
  // Ratatoskr/Telegram path. Delivery state is persisted on each alert row, so
  // repeats are quiet and transport failures retry on later collector cycles.
  try {
    const { sendCriticalAlertNotifications } = require('./notify');
    const result = await sendCriticalAlertNotifications(db);
    if (result.pending > 0) {
      console.log(`  Critical notifications: ${result.sent} sent, ${result.failed} failed`);
    }
  } catch (err) {
    console.error('  Critical notification check failed:', err.message);
  }

  // 10. Sync alert state changes to Munin
  try {
    await syncAlertsToMunin(db);
  } catch (err) {
    console.warn('  Munin alert sync failed:', err.message);
  }

  // 11. Self-heal: check for persistently unhealthy services, submit Hugin tasks
  try {
    await checkAndHeal(db);
  } catch (err) {
    console.warn('  Self-heal check failed:', err.message);
  }

  // This path is default-off and isolated from the operational probes above.
  // It uses only the explicitly gated code-health sources and stores static
  // audit statuses; no request handler performs collection.
  let codeHealthConfig = null;
  try {
    codeHealthConfig = loadCodeHealthRuntimeConfig();
    const codeHealth = await runCodeHealthCollection(db, codeHealthConfig);
    if (codeHealth.status !== 'disabled') console.log(`  Code health collection: ${codeHealth.status}`);
  } catch {
    console.warn('  Code health collection failed');
  }
  // Stale objective evidence raises a warning per repository (never critical,
  // so no push). Rules live in code-health-alerts.js.
  try {
    const { evaluateCodeHealthStalenessAlerts } = require('./code-health-alerts');
    const staleness = evaluateCodeHealthStalenessAlerts(db, {
      enabled: codeHealthConfig?.objectiveEnabled === true,
      configured: codeHealthConfig?.objectiveConfigured === true,
    });
    if (staleness.stale.length) console.log(`  Code health stale: ${staleness.stale.map((item) => item.repository).join(', ')}`);
  } catch (err) {
    console.warn(`  Code health staleness check failed: ${err.message}`);
  }
  // Scheduled GitHub workflows that act as off-host checks (HEIM-113). Rules
  // and the 30-min poll gate live in workflow-watch.js.
  try {
    const { evaluateWorkflowWatches, loadWorkflowWatches } = require('./workflow-watch');
    const { watches, errors } = loadWorkflowWatches();
    for (const e of errors) console.warn(`  Workflow watch config: ${e}`);
    const wf = await evaluateWorkflowWatches(db, { watches });
    if (wf.polled) {
      console.log(`  Workflow watches: ${wf.passing.length} passing, ${wf.failing.length} failing, ${wf.stale.length} stale, ${wf.unknown.length} unknown`);
    }
  } catch (err) {
    console.warn(`  Workflow watch check failed: ${err.message}`);
  }

  // Daily Post-Quantum & Cryptography readiness audit (HEIM-140 / GRIM-285).
  // Gated to once per 24h via its persisted snapshot; only transitions log
  // events, red raises critical alerts, yellow raises quiet warnings.
  try {
    const { runPqcAudit } = require('./pqc-audit');
    const pqc = runPqcAudit(db);
    if (pqc.ran) {
      console.log(`  PQC audit: ${pqc.status} (green=${pqc.summary.green}, yellow=${pqc.summary.yellow}, red=${pqc.summary.red}, changes=${pqc.changes.length})`);
    }
  } catch (err) {
    console.warn(`  PQC audit failed: ${err.message}`);
  }

  db.close();
  console.log(`[${new Date().toISOString()}] Collection cycle complete`);
}

module.exports = { collectNasMetrics, runReliabilityJourneys };

if (require.main === module) {
  run().catch(err => {
    console.error('Collector fatal error:', err);
    process.exit(1);
  });
}
