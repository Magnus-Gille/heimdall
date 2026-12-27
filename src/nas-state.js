'use strict';

// NAS liveness state machine — persisted to DB for cross-process access
// States: unknown, healthy, unreachable, ssh_broken, degraded
// Stale overlay: >15min amber, >1h red

const STATES = {
  UNKNOWN: 'unknown',
  HEALTHY: 'healthy',
  UNREACHABLE: 'unreachable',
  SSH_BROKEN: 'ssh_broken',
  DEGRADED: 'degraded',
};

function ensureNASStateTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS nas_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state TEXT NOT NULL DEFAULT 'unknown',
      detail TEXT,
      last_success TEXT
    )
  `);
  // Ensure exactly one row
  db.prepare(`INSERT OR IGNORE INTO nas_state (id, state) VALUES (1, 'unknown')`).run();
}

function getState(db) {
  ensureNASStateTable(db);
  const row = db.prepare('SELECT state, detail, last_success FROM nas_state WHERE id = 1').get();
  const stale = getStaleLevel(row?.last_success);
  return {
    state: row?.state || STATES.UNKNOWN,
    detail: row?.detail || null,
    lastSuccess: row?.last_success || null,
    stale,
  };
}

function getStaleLevel(lastSuccess) {
  if (!lastSuccess) return 'red';
  const ageMs = Date.now() - new Date(lastSuccess).getTime();
  if (ageMs > 3600000) return 'red';   // >1h
  if (ageMs > 900000) return 'amber';  // >15m
  return null;
}

function recordState(db, state, detail) {
  ensureNASStateTable(db);
  if (state === STATES.HEALTHY) {
    db.prepare(
      'UPDATE nas_state SET state = ?, detail = ?, last_success = ? WHERE id = 1'
    ).run(state, detail || null, new Date().toISOString());
  } else {
    db.prepare(
      'UPDATE nas_state SET state = ?, detail = ? WHERE id = 1'
    ).run(state, detail || null);
  }
}

const NAS_ALERT_TITLE = 'NAS unreachable';
const NAS_ALERT_DEDUP_KEY = 'heimdall:nas-unreachable';

/**
 * Keep a dedicated, re-asserted alert in step with the NAS liveness state.
 * Without it a dead NAS is only an event plus the shared collector-watchdog
 * alert, and backup-staleness alerts (evaluated only while the NAS answers)
 * are reaped as "no data" after 6 h (HEIM-117).
 */
function syncNasAlert(db, state, detail, opts = {}) {
  const { createAlert } = require('./alerts');
  const { resolveAlertByDedupKey } = require('./db');
  const noData = state === STATES.DEGRADED && opts.noData === true;
  if (state === STATES.UNREACHABLE || state === STATES.SSH_BROKEN || noData) {
    const why = state === STATES.UNREACHABLE
      ? 'ping failed'
      : noData
        ? 'host answers over SSH but no probe returned data'
        : `SSH collection failed${detail ? `: ${detail}` : ''}`;
    createAlert(db, 'nas', 'system', 'critical', NAS_ALERT_TITLE,
      `NAS has not reported (${why}). Backups to the NAS are not being verified while it is down.`,
      { dedup_key: NAS_ALERT_DEDUP_KEY, source: 'collector' });
    // Backup-freshness alerts are only evaluated while the NAS answers. Keep the
    // ones already open alive, otherwise alert-reaper closes them as "no data"
    // after 6 h, exactly when the backups cannot be verified at all.
    db.prepare(`
      UPDATE alerts SET last_observed_at = ?
      WHERE host = 'nas' AND category = 'backup' AND resolved_at IS NULL
    `).run(new Date().toISOString());
  } else if (state === STATES.HEALTHY || state === STATES.DEGRADED) {
    resolveAlertByDedupKey(db, NAS_ALERT_DEDUP_KEY);
  }
}

module.exports = {
  NAS_ALERT_TITLE,
  syncNasAlert,
  STATES,
  getState,
  getStaleLevel,
  recordState,
  ensureNASStateTable,
};
