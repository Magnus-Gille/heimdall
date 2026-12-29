'use strict';

// Byte-for-byte contract source is vendored under docs/vendor; this is the
// deliberately small JS verifier for the closed, metadata-only v1 projection.
// It has no controller, delivery, policy, target, or recovery capability.
const crypto = require('node:crypto');
const ID = /^[a-z][a-z0-9-]{2,62}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const PHASES = new Set(['prepare', 'apply', 'verify', 'watch', 'commit', 'unknown', 'recover', 'quarantine', 'disarm', 'terminally-blocked']);
const BOUNDS = { prepare: [1, 1], apply: [2, 2], verify: [3, 3], watch: [4, 4], commit: [5, 5], unknown: [2, 5], recover: [3, 6], quarantine: [4, 7], disarm: [5, 8], 'terminally-blocked': [3, 8] };
const MAX_WITHOUT_WATCH = { prepare: 1, apply: 2, verify: 3, unknown: 4, recover: 5, quarantine: 6, disarm: 7, 'terminally-blocked': 7 };
const MIN_WITH_WATCH = { watch: 4, commit: 5, unknown: 5, recover: 6, quarantine: 7, disarm: 8, 'terminally-blocked': 6 };
const TOP = ['kind', 'schema_version', 'result_id', 'source', 'freshness', 'execution_epoch', 'journal', 'receipt', 'probe_coverage', 'reconciliation', 'phase', 'outcome', 'health', 'promotion_eligible', 'recovery', 'result_digest', 'extensions'];
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const validResultUtc = (v) => typeof v === 'string' && UTC.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().replace('.000Z', 'Z') === v;
const strictUtc = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().replace('.000Z', 'Z') === v;
const validId = (v) => typeof v === 'string' && ID.test(v);
const validDigest = (v) => typeof v === 'string' && DIGEST.test(v);
const canonicalJson = (v) => v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]` : JSON.stringify(v);
function autonomyDigest(v, omit) { const copy = JSON.parse(JSON.stringify(v)); if (omit) delete copy[omit]; return `sha256:${crypto.createHash('sha256').update(canonicalJson(copy)).digest('hex')}`; }
function fail(reason) { return { ok: false, reason }; }
function boundedStructure(root) {
  const stack = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { value, depth } = stack.pop();
    if (++nodes > 10000 || depth > 64) return false;
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) stack.push({ value: child, depth: depth + 1 });
    }
  }
  return true;
}
function expectedOutcome(r) {
  if (r.reconciliation === 'unreconciled') return 'unreconciled';
  if (r.reconciliation === 'failed') return 'failed';
  if (r.phase === 'unknown') return 'unknown';
  if (r.phase === 'terminally-blocked') return 'terminally-blocked';
  if (r.phase === 'disarm') return 'disarmed';
  if (r.phase === 'recover' || r.phase === 'quarantine') return 'recovered-by-worker';
  if (r.phase === 'commit') return Date.parse(r.freshness.evaluated_at) >= Date.parse(r.freshness.valid_until) ? 'stale' : (r.probe_coverage.expected_count > 0 && r.probe_coverage.state === 'complete' ? 'clean' : 'unknown');
  return 'failed';
}
const SOURCE_KEYS = ['source_id', 'source_revision_digest', 'configuration_digest'];
const FRESHNESS_KEYS = ['observed_at', 'valid_until', 'evaluated_at'];
const JOURNAL_KEYS = ['journal_id', 'binding_digest', 'config_digest', 'tail_sequence', 'tail_recorded_at', 'tail_receipt_digest', 'watch_anchor'];
const ANCHOR_KEYS = ['kind', 'schema_version', 'journal_id', 'mutation_id', 'attempt_id', 'target_scope_digest', 'candidate_digest', 'binding_digest', 'journal_tail_digest', 'anchored_at', 'anchor_digest'];
const RECEIPT_KEYS = ['receipt_id', 'receipt_digest', 'journal_id', 'binding_digest', 'journal_tail_digest', 'reconciliation'];
const COVERAGE_KEYS = ['expected_count', 'observed_count', 'state'];
const RECOVERY_KEYS = ['state', 'reason_digest'];
const VALID_RECONCILIATIONS = new Set(['reconciled', 'unreconciled', 'failed']);
const VALID_OUTCOMES = new Set(['clean', 'unknown', 'stale', 'unreconciled', 'failed', 'recovered-by-worker', 'disarmed', 'terminally-blocked']);
const VALID_HEALTH = new Set(['healthy', 'unknown', 'unhealthy']);
const VALID_RECOVERY_STATES = new Set(['not-required', 'unknown', 'failed', 'recovered-by-worker', 'disarmed', 'terminally-blocked']);
const UNKNOWN_OUTCOMES = new Set(['unknown', 'stale', 'unreconciled']);

function recoveryFor(outcome) { return outcome === 'clean' ? 'not-required' : UNKNOWN_OUTCOMES.has(outcome) ? 'unknown' : outcome; }

function validSchema(r, now) {
  if (!Number.isFinite(now) || !boundedStructure(r) || !exact(r, TOP)) return false;
  if (r.kind !== 'maintenance-execution-result' || r.schema_version !== 'v1') return false;
  if (!Array.isArray(r.extensions) || r.extensions.length) return false;
  if (!validDigest(r.result_digest)) return false;
  return r.result_digest === autonomyDigest(r, 'result_digest');
}

function validSource(r) {
  const s = r.source;
  if (!exact(s, SOURCE_KEYS) || s.source_id !== 'brokkr-maintenance' || !validId(s.source_id)) return false;
  return validDigest(s.source_revision_digest) && validDigest(s.configuration_digest);
}

function validFreshness(r, now) {
  const f = r.freshness;
  if (!exact(f, FRESHNESS_KEYS)) return false;
  if (!validResultUtc(f.observed_at) || !validResultUtc(f.valid_until) || !validResultUtc(f.evaluated_at)) return false;
  const observed = Date.parse(f.observed_at);
  const validUntil = Date.parse(f.valid_until);
  const evaluated = Date.parse(f.evaluated_at);
  if (validUntil <= observed || evaluated < observed) return false;
  return observed <= now && evaluated <= now;
}

function validEpoch(r) {
  return Number.isSafeInteger(r.execution_epoch) && r.execution_epoch >= 1;
}

function validJournal(r) {
  const j = r.journal;
  if (!exact(j, JOURNAL_KEYS) || !validId(j.journal_id) || !validDigest(j.binding_digest)) return false;
  if (r.result_id !== `result-${j.binding_digest.slice(7, 39)}` || !validId(r.result_id)) return false;
  if (j.config_digest !== r.source.configuration_digest) return false;
  if (!Number.isInteger(j.tail_sequence) || j.tail_sequence < 1) return false;
  if (!strictUtc(j.tail_recorded_at) || Date.parse(r.freshness.evaluated_at) < Date.parse(j.tail_recorded_at)) return false;
  return validDigest(j.tail_receipt_digest);
}

function validSequence(r) {
  const bounds = BOUNDS[r.phase];
  return Boolean(bounds && r.journal.tail_sequence >= bounds[0] && r.journal.tail_sequence <= bounds[1]);
}

function validWatchAnchorIdentity(a, j) {
  if (!exact(a, ANCHOR_KEYS) || a.kind !== 'brokkr-durable-watch-anchor' || a.schema_version !== 'v1') return false;
  if (a.journal_id !== j.journal_id || a.mutation_id !== j.journal_id || a.binding_digest !== j.binding_digest) return false;
  return validId(a.mutation_id) && validId(a.attempt_id);
}

function validWatchAnchorProof(a, r) {
  if (!validDigest(a.target_scope_digest) || !validDigest(a.candidate_digest) || !validDigest(a.journal_tail_digest)) return false;
  if (!strictUtc(a.anchored_at) || Date.parse(r.freshness.evaluated_at) < Date.parse(a.anchored_at)) return false;
  if (r.phase !== 'watch' && Date.parse(r.journal.tail_recorded_at) < Date.parse(a.anchored_at)) return false;
  return a.anchor_digest === autonomyDigest(a, 'anchor_digest');
}

function validWatchAnchor(r) {
  const a = r.journal.watch_anchor;
  if (a === null) {
    const maxWithout = MAX_WITHOUT_WATCH[r.phase];
    return !(r.phase === 'watch' || r.phase === 'commit' || (maxWithout !== undefined && r.journal.tail_sequence > maxWithout));
  }
  const minWith = MIN_WITH_WATCH[r.phase];
  if (minWith === undefined || r.journal.tail_sequence < minWith) return false;
  return validWatchAnchorIdentity(a, r.journal) && validWatchAnchorProof(a, r);
}

function validWatchWindow(r) {
  if (r.phase !== 'commit') return true;
  const a = r.journal.watch_anchor;
  const delta = Date.parse(r.journal.tail_recorded_at) - Date.parse(a && a.anchored_at);
  return delta >= 3600000 && delta <= 3900000;
}

function validReceipt(r) {
  const rc = r.receipt;
  if (!exact(rc, RECEIPT_KEYS)) return false;
  if (!validId(rc.receipt_id) || rc.receipt_digest !== autonomyDigest(rc, 'receipt_digest')) return false;
  if (rc.journal_id !== r.journal.journal_id || rc.binding_digest !== r.journal.binding_digest) return false;
  if (rc.journal_tail_digest !== r.journal.tail_receipt_digest || rc.reconciliation !== r.reconciliation) return false;
  return VALID_RECONCILIATIONS.has(r.reconciliation);
}

function validCoverage(r) {
  const c = r.probe_coverage;
  if (!exact(c, COVERAGE_KEYS)) return false;
  if (!Number.isInteger(c.expected_count) || c.expected_count < 0 || c.expected_count > 1024) return false;
  if (!Number.isInteger(c.observed_count) || c.observed_count < 0 || c.observed_count > c.expected_count) return false;
  const expectedState = c.expected_count === 0 ? 'unknown' : (c.observed_count === c.expected_count ? 'complete' : 'incomplete');
  return c.state === expectedState;
}

function validState(r) {
  if (!PHASES.has(r.phase) || !VALID_OUTCOMES.has(r.outcome) || !VALID_HEALTH.has(r.health)) return false;
  if (typeof r.promotion_eligible !== 'boolean' || !exact(r.recovery, RECOVERY_KEYS)) return false;
  if (!VALID_RECOVERY_STATES.has(r.recovery.state)) return false;
  return r.recovery.reason_digest === null || validDigest(r.recovery.reason_digest);
}

function validHealthClaim(r) {
  const outcome = expectedOutcome(r);
  const clean = outcome === 'clean'
    && r.probe_coverage.expected_count > 0
    && r.probe_coverage.state === 'complete'
    && r.probe_coverage.observed_count === r.probe_coverage.expected_count;
  const health = clean ? 'healthy' : (UNKNOWN_OUTCOMES.has(outcome) ? 'unknown' : 'unhealthy');
  if (r.outcome !== outcome || r.health !== health || r.promotion_eligible !== clean) return false;
  if (r.recovery.state !== recoveryFor(outcome)) return false;
  return clean ? r.recovery.reason_digest === null : validDigest(r.recovery.reason_digest);
}

const RESULT_CHECKS = [
  ['schema', validSchema],
  ['source', validSource],
  ['freshness', validFreshness],
  ['epoch', validEpoch],
  ['journal', validJournal],
  ['sequence', validSequence],
  ['watch_anchor', validWatchAnchor],
  ['watch_window', validWatchWindow],
  ['receipt', validReceipt],
  ['coverage', validCoverage],
  ['state', validState],
  ['health_claim', validHealthClaim],
];

function validateMaintenanceExecutionResult(r, now = Date.now()) {
  for (const [reason, check] of RESULT_CHECKS) {
    if (!check(r, now)) return fail(reason);
  }
  return { ok: true, value: r };
}
function displayState(r, now = Date.now()) { const valid = validateMaintenanceExecutionResult(r, now); if (!valid.ok) return 'unknown'; if (Date.parse(r.freshness.valid_until) <= now) return 'stale'; return r.health === 'healthy' && r.promotion_eligible ? 'healthy' : r.outcome; }
module.exports = { validateMaintenanceExecutionResult, displayState, autonomyDigest, canonicalJson };
