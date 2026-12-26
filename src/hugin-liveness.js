'use strict';

// Content-blind Hugin worker liveness evaluator following Magnus-Gille/hugin
// `docs/worker-liveness.md` (PR #393 / issue #389).

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const MAX_POLL_INTERVAL_MS = 3_600_000;
const MIN_THRESHOLD_MS = 180_000;
const MAX_FUTURE_SKEW_MS = 60_000;
const WORKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function parsePollIntervalMs(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_POLL_INTERVAL_MS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_POLL_INTERVAL_MS;
  return Math.min(n, MAX_POLL_INTERVAL_MS);
}

function computeWorkerLivenessThresholdMs(pollIntervalMs = DEFAULT_POLL_INTERVAL_MS) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0 || pollIntervalMs > MAX_POLL_INTERVAL_MS) {
    throw new RangeError(`pollIntervalMs must be a positive integer <= ${MAX_POLL_INTERVAL_MS}`);
  }
  return Math.max(3 * pollIntervalMs, MIN_THRESHOLD_MS);
}

function isValidWorkerId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && WORKER_ID_RE.test(value);
}

function isValidCurrentTask(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string' || value.length > 200 || !value.startsWith('tasks/')) return false;
  if (/\s/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) return false;
  }
  return true;
}

function computeAttention(state, pendingCount) {
  if (state === 'healthy-idle' || state === 'healthy-busy') return false;
  if (typeof pendingCount === 'number' && Number.isFinite(pendingCount) && pendingCount === 0) return false;
  return true;
}

/**
 * Assess Hugin worker liveness from a raw `tasks/_heartbeat` entry.
 *
 * Returns a content-blind verdict:
 *   { state, attention, ageMs, thresholdMs, workerId, currentTask, polledAt, reason }
 */
function assessWorkerLiveness({ heartbeat, now = Date.now(), pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, pendingCount = null } = {}) {
  const thresholdMs = computeWorkerLivenessThresholdMs(pollIntervalMs);

  if (heartbeat && heartbeat.readError) {
    return {
      state: 'unknown',
      attention: false,
      ageMs: null,
      thresholdMs,
      workerId: null,
      currentTask: null,
      polledAt: null,
      reason: 'failed to read tasks/_heartbeat from Munin DB',
    };
  }

  if (!heartbeat || heartbeat.raw === undefined || heartbeat.raw === null) {
    return {
      state: 'absent',
      attention: computeAttention('absent', pendingCount),
      ageMs: null,
      thresholdMs,
      workerId: null,
      currentTask: null,
      polledAt: null,
      reason: 'no tasks/_heartbeat entry found',
    };
  }

  let data;
  try {
    data = typeof heartbeat.raw === 'string' ? JSON.parse(heartbeat.raw) : heartbeat.raw;
  } catch {
    return {
      state: 'malformed',
      attention: computeAttention('malformed', pendingCount),
      ageMs: null,
      thresholdMs,
      workerId: null,
      currentTask: null,
      polledAt: null,
      reason: 'heartbeat JSON could not be parsed',
    };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      state: 'malformed',
      attention: computeAttention('malformed', pendingCount),
      ageMs: null,
      thresholdMs,
      workerId: null,
      currentTask: null,
      polledAt: null,
      reason: 'heartbeat payload is not a JSON object',
    };
  }

  if (data.worker_id !== undefined && !isValidWorkerId(data.worker_id)) {
    return {
      state: 'malformed',
      attention: computeAttention('malformed', pendingCount),
      ageMs: null,
      thresholdMs,
      workerId: null,
      currentTask: null,
      polledAt: null,
      reason: 'heartbeat worker_id failed validation',
    };
  }

  if (!isValidCurrentTask(data.current_task)) {
    return {
      state: 'malformed',
      attention: computeAttention('malformed', pendingCount),
      ageMs: null,
      thresholdMs,
      workerId: data.worker_id ?? null,
      currentTask: null,
      polledAt: null,
      reason: 'heartbeat current_task failed validation',
    };
  }

  const polledAtRaw = typeof data.polled_at === 'string' && data.polled_at
    ? data.polled_at
    : (typeof heartbeat.updated_at === 'string' ? heartbeat.updated_at : null);
  const polledAt = polledAtRaw && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(polledAtRaw)
    ? `${polledAtRaw.replace(' ', 'T')}Z`
    : polledAtRaw;
  const parsedMs = polledAt ? Date.parse(polledAt) : NaN;
  if (!Number.isFinite(parsedMs)) {
    return {
      state: 'malformed',
      attention: computeAttention('malformed', pendingCount),
      ageMs: null,
      thresholdMs,
      workerId: data.worker_id ?? null,
      currentTask: data.current_task ?? null,
      polledAt: null,
      reason: 'heartbeat polled_at is missing or invalid',
    };
  }

  const ageMs = now - parsedMs;
  if (ageMs < -MAX_FUTURE_SKEW_MS) {
    return {
      state: 'malformed',
      attention: computeAttention('malformed', pendingCount),
      ageMs,
      thresholdMs,
      workerId: data.worker_id ?? null,
      currentTask: data.current_task ?? null,
      polledAt,
      reason: 'heartbeat polled_at exceeds future clock-skew tolerance',
    };
  }

  const effectiveAgeMs = Math.max(0, ageMs);
  const workerId = data.worker_id ?? null;
  const currentTask = data.current_task ?? null;

  if (effectiveAgeMs > thresholdMs) {
    return {
      state: 'stale',
      attention: computeAttention('stale', pendingCount),
      ageMs: effectiveAgeMs,
      thresholdMs,
      workerId,
      currentTask,
      polledAt,
      reason: `heartbeat age ${Math.round(effectiveAgeMs / 1000)}s exceeds threshold ${Math.round(thresholdMs / 1000)}s`,
    };
  }

  const state = currentTask ? 'healthy-busy' : 'healthy-idle';
  return {
    state,
    attention: false,
    ageMs: effectiveAgeMs,
    thresholdMs,
    workerId,
    currentTask,
    polledAt,
    reason: currentTask ? 'worker heartbeat fresh (task running)' : 'worker heartbeat fresh (idle)',
  };
}

module.exports = {
  DEFAULT_POLL_INTERVAL_MS,
  MAX_POLL_INTERVAL_MS,
  MIN_THRESHOLD_MS,
  MAX_FUTURE_SKEW_MS,
  parsePollIntervalMs,
  computeWorkerLivenessThresholdMs,
  assessWorkerLiveness,
};
