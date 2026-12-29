'use strict';

const CORE_METRICS = Object.freeze([
  'complex_functions',
  'unused_candidates',
  'coverage',
  'ci_first_attempt',
  'confirmed_regressions',
]);
const CORE_METRIC_SET = new Set(CORE_METRICS);
const CUSTOM_METRIC_ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const CUSTOM_UNIT_RE = /^[A-Za-z0-9%/_-]{1,24}$/;
const REF_ID_RE = /^ref:[a-z0-9][a-z0-9-]{0,95}$/;
const TIMESTAMP_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const DETAIL_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

const CUSTOM_DIRECTIONS = Object.freeze(['lower_is_better', 'higher_is_better', 'neutral']);
const CUSTOM_STATUSES = Object.freeze(['measured', 'unknown', 'unsupported', 'failed', 'stale']);
const CUSTOM_REASONS = Object.freeze([
  'not-collected',
  'unsupported-tool',
  'scope-unavailable',
  'incomplete-input',
  'producer-error',
  'stale-source',
  'redacted',
]);
const MAX_CUSTOM_METRICS = 20;
const MAX_DETAIL_KEYS = 6;
const ENVELOPE_KEYS = Object.freeze([
  'observed_at',
  'source',
  'population',
  'unit',
  'status',
  'payload',
  'reason',
  'slot_ref',
]);
const SOURCE_KEYS = Object.freeze([
  'run_ref',
  'attempt',
  'tool',
  'language',
  'platform',
  'feature_refs',
  'metric_version',
  'scope_version',
  'config_digest',
  'scope_digest',
]);
const PAYLOAD_ALLOWED_KEYS = new Set(['value', 'denominator', 'baseline', 'threshold', 'details']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function exactKeys(value, expected) {
  if (!isPlainObject(value)) return false;
  return canonical(Object.keys(value).sort()) === canonical([...expected].sort());
}

function isCoreMetric(name) {
  return typeof name === 'string' && CORE_METRIC_SET.has(name);
}

function isValidCustomMetricId(name) {
  return typeof name === 'string' && !CORE_METRIC_SET.has(name) && CUSTOM_METRIC_ID_RE.test(name);
}

function normalizeCustomSlotMeta(rawSlot, metricDefaults = null) {
  const merged = isPlainObject(metricDefaults) ? { ...metricDefaults, ...rawSlot } : rawSlot;
  const label = typeof merged?.label === 'string' ? merged.label.trim() : '';
  if (!label || label.length > 64) throw new Error('custom metric slot requires a bounded label (1-64 chars)');
  const shortRaw = merged?.short_label != null ? String(merged.short_label).trim() : label.slice(0, 16);
  if (!shortRaw || shortRaw.length > 16) throw new Error('custom metric slot short_label must be 1-16 chars');
  const help = merged?.help != null ? String(merged.help).trim() : '';
  if (help.length > 200) throw new Error('custom metric slot help must be at most 200 chars');
  const unit = typeof merged?.unit === 'string' ? merged.unit.trim() : '';
  if (!CUSTOM_UNIT_RE.test(unit)) throw new Error('custom metric slot unit is invalid');
  const direction = merged?.direction ?? 'neutral';
  if (!CUSTOM_DIRECTIONS.includes(direction)) throw new Error('custom metric slot direction is invalid');
  return {
    custom: true,
    label,
    short_label: shortRaw,
    help,
    unit,
    direction,
  };
}

function stripCustomMetrics(snapshot) {
  if (!isPlainObject(snapshot) || !Object.hasOwn(snapshot, 'custom_metrics')) return snapshot;
  const copy = { ...snapshot };
  delete copy.custom_metrics;
  return copy;
}

function validateDigest(digest) {
  return exactKeys(digest, ['algorithm', 'value'])
    && digest.algorithm === 'sha256'
    && typeof digest.value === 'string'
    && SHA256_RE.test(digest.value);
}

function validateRefArray(refs, { min = 0, max = 1000 } = {}) {
  if (!Array.isArray(refs) || refs.length < min || refs.length > max) return false;
  const seen = new Set();
  for (const ref of refs) {
    if (typeof ref !== 'string' || !REF_ID_RE.test(ref) || seen.has(ref)) return false;
    seen.add(ref);
  }
  return true;
}

function validateSourceObject(source) {
  if (!exactKeys(source, SOURCE_KEYS)) return false;
  if (typeof source.run_ref !== 'string' || !REF_ID_RE.test(source.run_ref)) return false;
  if (!Number.isSafeInteger(source.attempt) || source.attempt < 1) return false;
  if (!exactKeys(source.tool, ['name', 'version'])
    || typeof source.tool.name !== 'string' || !TOKEN_RE.test(source.tool.name)
    || typeof source.tool.version !== 'string' || !TOKEN_RE.test(source.tool.version)) return false;
  if (typeof source.language !== 'string' || !TOKEN_RE.test(source.language)) return false;
  if (typeof source.platform !== 'string' || !TOKEN_RE.test(source.platform)) return false;
  if (!validateRefArray(source.feature_refs, { min: 0, max: 30 })) return false;
  if (typeof source.metric_version !== 'string' || !TOKEN_RE.test(source.metric_version)) return false;
  if (typeof source.scope_version !== 'string' || !TOKEN_RE.test(source.scope_version)) return false;
  if (!validateDigest(source.config_digest) || !validateDigest(source.scope_digest)) return false;
  return true;
}

function validatePopulationObject(population) {
  if (!exactKeys(population, ['included_refs', 'excluded_refs'])) return false;
  if (!validateRefArray(population.included_refs, { min: 1, max: 1000 })) return false;
  if (!validateRefArray(population.excluded_refs, { min: 0, max: 1000 })) return false;
  const included = new Set(population.included_refs);
  for (const ref of population.excluded_refs) {
    if (included.has(ref)) return false;
  }
  return true;
}

function validateCustomPayload(payload) {
  if (!isPlainObject(payload)) return 'payload must be an object';
  for (const key of Object.keys(payload)) {
    if (!PAYLOAD_ALLOWED_KEYS.has(key)) return `payload contains unknown key ${key}`;
  }
  if (typeof payload.value !== 'number' || !Number.isFinite(payload.value)) {
    return 'payload.value must be a finite number';
  }
  if (payload.denominator !== undefined && payload.denominator !== null
    && (typeof payload.denominator !== 'number' || !Number.isFinite(payload.denominator) || payload.denominator <= 0)) {
    return 'payload.denominator must be a finite positive number or null';
  }
  if (payload.baseline !== undefined && payload.baseline !== null
    && (typeof payload.baseline !== 'number' || !Number.isFinite(payload.baseline))) {
    return 'payload.baseline must be a finite number or null';
  }
  if (payload.threshold !== undefined && payload.threshold !== null
    && (typeof payload.threshold !== 'number' || !Number.isFinite(payload.threshold))) {
    return 'payload.threshold must be a finite number or null';
  }
  if (payload.details !== undefined && payload.details !== null) {
    if (!isPlainObject(payload.details)) return 'payload.details must be an object or null';
    const entries = Object.entries(payload.details);
    if (entries.length > MAX_DETAIL_KEYS) return 'payload.details exceeds maximum key count';
    for (const [k, v] of entries) {
      if (!DETAIL_KEY_RE.test(k)) return `payload.details key ${k} is invalid`;
      if (typeof v !== 'boolean' && (typeof v !== 'number' || !Number.isFinite(v))) {
        return `payload.details.${k} must be a finite number or boolean`;
      }
    }
  }
  return null;
}

function validateCustomMetrics(snapshot, expectedRepo, provenance) {
  if (!Object.hasOwn(snapshot, 'custom_metrics') || snapshot.custom_metrics === undefined) {
    return { valid: true, errors: [] };
  }
  const errors = [];
  const fail = (path, msg) => errors.push(`${path}: ${msg}`);
  if (!isPlainObject(snapshot.custom_metrics)) {
    fail('$.custom_metrics', 'must be a plain object');
    return { valid: false, errors };
  }
  const entries = Object.entries(snapshot.custom_metrics);
  if (entries.length > MAX_CUSTOM_METRICS) {
    fail('$.custom_metrics', `exceeds maximum of ${MAX_CUSTOM_METRICS} custom metrics`);
    return { valid: false, errors };
  }
  const registeredCustomSlots = expectedRepo?.slots?.filter((slot) => slot.custom === true) ?? [];
  if (registeredCustomSlots.length === 0) {
    fail('$.custom_metrics', 'repository has no registered custom metric slots');
    return { valid: false, errors };
  }
  const expectedRunRef = `ref:github-run-${provenance.runId}-attempt-${provenance.attempt}`;
  const snapshotObservedMs = Date.parse(snapshot.observed_at);

  for (const [metricName, metric] of entries) {
    const p = `$.custom_metrics.${metricName}`;
    if (!isValidCustomMetricId(metricName)) {
      fail(p, 'metric name is not a valid custom metric identifier');
      continue;
    }
    if (!isPlainObject(metric)) {
      fail(p, 'must be an object');
      continue;
    }
    const allowedEnvelope = metric.status === 'measured'
      ? ENVELOPE_KEYS
      : Object.hasOwn(metric, 'prior_snapshot_ref') ? [...ENVELOPE_KEYS, 'prior_snapshot_ref'] : ENVELOPE_KEYS;
    if (!exactKeys(metric, allowedEnvelope)) {
      fail(p, 'envelope keys do not match custom metric contract');
      continue;
    }
    const slot = expectedRepo.byRef.get(metric.slot_ref);
    if (!slot || slot.custom !== true || slot.metric !== metricName) {
      fail(`${p}.slot_ref`, 'slot is not registered as a custom metric for this repository');
      continue;
    }
    if (typeof metric.observed_at !== 'string' || !TIMESTAMP_RE.test(metric.observed_at)
      || !Number.isFinite(Date.parse(metric.observed_at))) {
      fail(`${p}.observed_at`, 'must be an ISO-8601 UTC timestamp');
    } else if (Date.parse(metric.observed_at) > snapshotObservedMs) {
      fail(`${p}.observed_at`, 'cannot be later than snapshot observed_at');
    }
    if (metric.unit !== slot.unit) {
      fail(`${p}.unit`, 'must match the registered slot unit');
    }
    if (!CUSTOM_STATUSES.includes(metric.status)) {
      fail(`${p}.status`, 'invalid status');
      continue;
    }
    if (metric.source !== null) {
      if (!validateSourceObject(metric.source)) {
        fail(`${p}.source`, 'source object is malformed');
      } else {
        if (metric.source.run_ref !== expectedRunRef || metric.source.attempt !== provenance.attempt) {
          fail(`${p}.source`, 'source run is not bound to authenticated workflow run');
        }
        if (metric.source.language !== slot.language
          || metric.source.platform !== slot.platform
          || metric.source.scope_version !== slot.scope_version
          || canonical([...(metric.source.feature_refs ?? [])].sort()) !== canonical([...slot.feature_refs].sort())
          || (slot.metric_version && metric.source.metric_version !== slot.metric_version)) {
          fail(`${p}.source`, 'source differs from registered slot scope');
        }
      }
    }
    if (metric.population !== null && !validatePopulationObject(metric.population)) {
      fail(`${p}.population`, 'population object is malformed');
    }
    if (metric.status === 'measured') {
      if (metric.source === null) fail(`${p}.source`, 'measured custom metric requires source');
      if (metric.population === null) fail(`${p}.population`, 'measured custom metric requires population');
      if (metric.reason !== null) fail(`${p}.reason`, 'measured custom metric must have null reason');
      const payloadErr = validateCustomPayload(metric.payload);
      if (payloadErr) fail(`${p}.payload`, payloadErr);
    } else {
      if (metric.payload !== null) fail(`${p}.payload`, 'non-measured custom metric must have null payload');
      if (!CUSTOM_REASONS.includes(metric.reason)) fail(`${p}.reason`, 'invalid reason code');
      if (Object.hasOwn(metric, 'prior_snapshot_ref')) {
        if (typeof metric.prior_snapshot_ref !== 'string' || !REF_ID_RE.test(metric.prior_snapshot_ref)
          || metric.prior_snapshot_ref === snapshot.snapshot_id) {
          fail(`${p}.prior_snapshot_ref`, 'invalid prior_snapshot_ref');
        }
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function currentCustomMetricStatus(metric, registeredSlot, asOf) {
  if (!metric || metric.status !== 'measured') return metric?.status ?? 'unknown';
  const asOfMs = Date.parse(asOf);
  const obsMs = Date.parse(metric.observed_at);
  if (!Number.isFinite(asOfMs) || !Number.isFinite(obsMs)) return 'unknown';
  const age = asOfMs - obsMs;
  if (age < 0) return 'unknown';
  const cap = Number.isFinite(registeredSlot?.freshness_ms) && registeredSlot.freshness_ms > 0
    ? registeredSlot.freshness_ms
    : 10 * 86400000;
  return age > cap ? 'stale' : 'measured';
}

function customSeriesKey(snapshot, metricName, metric) {
  if (!metric || metric.status !== 'measured' || !metric.source) return null;
  const sourcePolicy = { ...metric.source };
  delete sourcePolicy.run_ref;
  delete sourcePolicy.attempt;
  sourcePolicy.feature_refs = [...(sourcePolicy.feature_refs ?? [])].sort();
  const semantics = {
    has_denominator: metric.payload?.denominator != null,
    threshold: metric.payload?.threshold ?? null,
  };
  return canonical({
    contract_version: snapshot.contract_version,
    repository: snapshot.repository,
    metric: metricName,
    slot_ref: metric.slot_ref,
    unit: metric.unit,
    sourcePolicy,
    semantics,
  });
}

module.exports = {
  CORE_METRICS,
  CUSTOM_DIRECTIONS,
  CUSTOM_STATUSES,
  CUSTOM_REASONS,
  isCoreMetric,
  isValidCustomMetricId,
  normalizeCustomSlotMeta,
  stripCustomMetrics,
  validateCustomMetrics,
  currentCustomMetricStatus,
  customSeriesKey,
};
