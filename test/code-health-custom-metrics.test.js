'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  isCoreMetric,
  isValidCustomMetricId,
  stripCustomMetrics,
  validateCustomMetrics,
  currentCustomMetricStatus,
  customSeriesKey,
} = require('../src/code-health/custom-metrics');
const { normalizeFlatSlots, normalizeScopedSlots } = require('../src/code-health/registry');
const { buildCodeHealthView, codeHealthPage } = require('../src/render/code-health');

const NOW = '2026-12-29T12:00:00Z';
const COMMIT = 'a'.repeat(40);
const DIGEST_A = 'b'.repeat(64);
const DIGEST_B = 'c'.repeat(64);
const PROVENANCE = Object.freeze({
  repositoryOwner: 'Magnus-Gille',
  repositoryName: 'sagascript',
  runId: 4201,
  attempt: 1,
  headSha: COMMIT,
});

const clone = (value) => JSON.parse(JSON.stringify(value));

function sampleSource(overrides = {}) {
  return {
    run_ref: `ref:github-run-${PROVENANCE.runId}-attempt-${PROVENANCE.attempt}`,
    attempt: PROVENANCE.attempt,
    tool: { name: 'clippy-policy', version: '1.0.0' },
    language: 'rust',
    platform: 'linux-x64',
    feature_refs: [],
    metric_version: 'clippy-debt-v1',
    scope_version: 'rust-workspace-v1',
    config_digest: { algorithm: 'sha256', value: DIGEST_A },
    scope_digest: { algorithm: 'sha256', value: DIGEST_B },
    ...overrides,
  };
}

function samplePopulation() {
  return {
    included_refs: ['ref:workspace-rust'],
    excluded_refs: [],
  };
}

function sampleCustomRegistry() {
  const repo = { owner: 'Magnus-Gille', name: 'sagascript' };
  const slots = normalizeScopedSlots({
    contract_version: '1.0',
    repository: repo,
    custom_metrics: {
      clippy_policy_debt: {
        label: 'Clippy policy debt',
        short_label: 'clippy',
        help: 'Total policy lints counted against the clippy baseline.',
        unit: 'lints',
        direction: 'lower_is_better',
      },
      pr_ci_wall_time_p50: {
        label: 'PR CI wall time p50',
        short_label: 'ci p50',
        help: 'Rolling median wall time for green PR CI runs.',
        unit: 'min',
        direction: 'lower_is_better',
      },
    },
    scopes: [
      {
        name: 'rust-core',
        slots: {
          complex_functions: {
            slot_ref: 'ref:slot-rust-complex',
            language: 'rust',
            platform: 'linux-x64',
            feature_refs: [],
            metric_version: 'rust-cyclomatic-v1',
            scope_version: 'rust-all-v1',
            freshness_days: 10,
          },
          clippy_policy_debt: {
            slot_ref: 'ref:slot-rust-clippy-debt',
            language: 'rust',
            platform: 'linux-x64',
            feature_refs: [],
            metric_version: 'clippy-debt-v1',
            scope_version: 'rust-workspace-v1',
            freshness_days: 10,
          },
        },
      },
      {
        name: 'ci-release',
        slots: {
          pr_ci_wall_time_p50: {
            slot_ref: 'ref:slot-ci-wall-p50',
            language: 'github-actions',
            platform: 'github-hosted',
            feature_refs: [],
            metric_version: 'pr-ci-wall-v1',
            scope_version: 'pr-ci-28d-v1',
            freshness_days: 2,
          },
        },
      },
    ],
  }, repo);
  return {
    source: repo,
    slots,
    byRef: new Map(slots.map((slot) => [slot.slot_ref, slot])),
  };
}

describe('code-health custom metrics registry & validation (HEIM-133)', () => {
  it('validates custom metric identifiers and separates them from core metrics', () => {
    assert.equal(isCoreMetric('complex_functions'), true);
    assert.equal(isCoreMetric('clippy_policy_debt'), false);
    assert.equal(isValidCustomMetricId('clippy_policy_debt'), true);
    assert.equal(isValidCustomMetricId('pr_ci_wall_time_p50'), true);
    assert.equal(isValidCustomMetricId('complex_functions'), false);
    assert.equal(isValidCustomMetricId('BadName'), false);
    assert.equal(isValidCustomMetricId('has-hyphen'), false);
    assert.equal(isValidCustomMetricId('1starts_with_digit'), false);
  });

  it('normalizes custom slots in both scoped and flat registries and rejects malformed metadata', () => {
    const scoped = sampleCustomRegistry();
    const clippy = scoped.byRef.get('ref:slot-rust-clippy-debt');
    assert.equal(clippy.custom, true);
    assert.equal(clippy.label, 'Clippy policy debt');
    assert.equal(clippy.short_label, 'clippy');
    assert.equal(clippy.unit, 'lints');
    assert.equal(clippy.direction, 'lower_is_better');
    assert.equal(clippy.scope, 'rust-core');

    const flat = normalizeFlatSlots({
      contract_version: '1.0',
      repository: { owner: 'Magnus-Gille', name: 'heimdall' },
      slots: [
        { slot_ref: 'ref:slot-cov', metric: 'coverage', language: 'javascript', platform: 'linux-x64', freshness_hours: 48, scope_version: 'v1' },
        {
          slot_ref: 'ref:slot-drift',
          metric: 'architecture_drift',
          label: 'Architecture drift',
          unit: 'exceptions',
          direction: 'lower_is_better',
          language: 'javascript',
          platform: 'linux-x64',
          freshness_hours: 48,
          scope_version: 'arch-v1',
        },
      ],
    }, { owner: 'Magnus-Gille', name: 'heimdall' });
    assert.equal(flat.length, 2);
    assert.equal(flat[1].custom, true);
    assert.equal(flat[1].short_label, 'Architecture dri');

    assert.throws(() => normalizeFlatSlots({
      contract_version: '1.0',
      repository: { owner: 'Magnus-Gille', name: 'heimdall' },
      slots: [{
        slot_ref: 'ref:slot-bad',
        metric: 'architecture_drift',
        unit: 'exceptions',
        language: 'javascript',
        platform: 'linux-x64',
        freshness_hours: 48,
        scope_version: 'arch-v1',
      }],
    }, { owner: 'Magnus-Gille', name: 'heimdall' }), /label/);

    assert.throws(() => normalizeFlatSlots({
      contract_version: '1.0',
      repository: { owner: 'Magnus-Gille', name: 'heimdall' },
      slots: [{
        slot_ref: 'ref:slot-bad',
        metric: 'architecture_drift',
        label: 'Drift',
        unit: 'exceptions',
        direction: 'up_and_down',
        language: 'javascript',
        platform: 'linux-x64',
        freshness_hours: 48,
        scope_version: 'arch-v1',
      }],
    }, { owner: 'Magnus-Gille', name: 'heimdall' }), /direction/);
  });

  it('strips custom_metrics cleanly before frozen v1 contract validation', () => {
    const snap = { contract_version: '1.0', snapshot_id: 'ref:s1', metrics: {}, custom_metrics: { a: {} } };
    const stripped = stripCustomMetrics(snap);
    assert.equal(Object.hasOwn(stripped, 'custom_metrics'), false);
    assert.equal(Object.hasOwn(snap, 'custom_metrics'), true);
  });

  it('validates measured and non-measured custom metrics and fails closed on violations', () => {
    const expected = sampleCustomRegistry();
    const validSnap = {
      contract_version: '1.0',
      snapshot_id: 'ref:snap-1',
      repository: { owner: 'Magnus-Gille', name: 'sagascript' },
      observed_at: NOW,
      custom_metrics: {
        clippy_policy_debt: {
          slot_ref: 'ref:slot-rust-clippy-debt',
          observed_at: NOW,
          source: sampleSource(),
          population: samplePopulation(),
          unit: 'lints',
          status: 'measured',
          payload: {
            value: 42,
            baseline: 50,
            details: { warnings: 42, errors: 0, baseline_exceeded: false },
          },
          reason: null,
        },
      },
    };
    const ok = validateCustomMetrics(validSnap, expected, PROVENANCE);
    assert.equal(ok.valid, true, JSON.stringify(ok.errors));

    // Fail closed when repo has no custom slots registered
    const coreOnlyRepo = { slots: [{ slot_ref: 'ref:slot-rust-complex', metric: 'complex_functions' }], byRef: new Map() };
    assert.equal(validateCustomMetrics(validSnap, coreOnlyRepo, PROVENANCE).valid, false);

    // Reject free-form string in payload.details (no producer prose allowed)
    const hostileDetails = clone(validSnap);
    hostileDetails.custom_metrics.clippy_policy_debt.payload.details.note = '<script>alert(1)</script>';
    assert.equal(validateCustomMetrics(hostileDetails, expected, PROVENANCE).valid, false);

    // Reject unbound run_ref
    const wrongRun = clone(validSnap);
    wrongRun.custom_metrics.clippy_policy_debt.source.run_ref = 'ref:github-run-9999-attempt-1';
    assert.equal(validateCustomMetrics(wrongRun, expected, PROVENANCE).valid, false);

    // Reject mismatched unit
    const wrongUnit = clone(validSnap);
    wrongUnit.custom_metrics.clippy_policy_debt.unit = 'warnings';
    assert.equal(validateCustomMetrics(wrongUnit, expected, PROVENANCE).valid, false);

    // Reject observed_at later than snapshot.observed_at
    const futureObs = clone(validSnap);
    futureObs.custom_metrics.clippy_policy_debt.observed_at = '2026-12-30T00:00:00Z';
    assert.equal(validateCustomMetrics(futureObs, expected, PROVENANCE).valid, false);

    // Accept non-measured custom metric with bounded reason and prior_snapshot_ref
    const unknownSnap = clone(validSnap);
    unknownSnap.custom_metrics.clippy_policy_debt = {
      slot_ref: 'ref:slot-rust-clippy-debt',
      observed_at: NOW,
      source: null,
      population: null,
      unit: 'lints',
      status: 'unknown',
      payload: null,
      reason: 'not-collected',
      prior_snapshot_ref: 'ref:snap-0',
    };
    assert.equal(validateCustomMetrics(unknownSnap, expected, PROVENANCE).valid, true);
  });

  it('computes freshness status and series keys for custom metrics', () => {
    const expected = sampleCustomRegistry();
    const slot = expected.byRef.get('ref:slot-rust-clippy-debt');
    const metric = {
      slot_ref: slot.slot_ref,
      observed_at: '2026-12-20T00:00:00Z',
      source: sampleSource(),
      unit: 'lints',
      status: 'measured',
      payload: { value: 42, threshold: 50 },
    };
    assert.equal(currentCustomMetricStatus(metric, slot, '2026-12-29T00:00:00Z'), 'measured');
    assert.equal(currentCustomMetricStatus(metric, slot, '2026-12-31T00:00:00Z'), 'stale');
    assert.equal(currentCustomMetricStatus(metric, slot, '2026-12-19T00:00:00Z'), 'unknown');

    const snap = { contract_version: '1.0', repository: { owner: 'Magnus-Gille', name: 'sagascript' } };
    const k1 = customSeriesKey(snap, 'clippy_policy_debt', metric);
    const samePolicyNewRun = customSeriesKey(snap, 'clippy_policy_debt', {
      ...metric,
      source: sampleSource({ run_ref: 'ref:github-run-9999-attempt-2', attempt: 2 }),
    });
    const diffThreshold = customSeriesKey(snap, 'clippy_policy_debt', {
      ...metric,
      payload: { value: 42, threshold: 40 },
    });
    assert.equal(k1, samePolicyNewRun);
    assert.notEqual(k1, diffThreshold);
  });
});

describe('code-health UI: unsupported slot hiding and custom metrics (HEIM-133)', () => {
  function emptySubjective() {
    return {
      records: [],
      aggregate: { occurrences: [], assessment_attempts: [] },
      collection: { status: 'unconfigured', last_attempt_at: null, last_success_at: null, last_error_code: null },
    };
  }

  function customPoint({ id, at, value, baseline = null, unit = 'lints', details = null, series = 's1', commit = COMMIT }) {
    return {
      kind: 'snapshot',
      snapshot_id: `ref:${id}`,
      commit,
      observed_at: at,
      collected_at: at,
      status: 'measured',
      current_status: 'measured',
      unit,
      language: 'rust',
      platform: 'linux-x64',
      metric_version: 'v1',
      scope_version: 'v1',
      tool: { name: 'clippy-policy', version: '1.0.0' },
      config_digest: DIGEST_A,
      scope_digest: DIGEST_B,
      feature_refs: [],
      series_key: series,
      payload: { value, ...(baseline != null ? { baseline } : {}), ...(details ? { details } : {}) },
      superseded: false,
    };
  }

  it('hides unsupported slots from the scope rack and revision log while preserving them in full evidence', () => {
    const complexPt = {
      kind: 'snapshot', snapshot_id: 'ref:c1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'measured', current_status: 'measured', unit: 'functions', series_key: 'cx-v1',
      payload: { threshold: 10, eligible_functions: 100, above_threshold_functions: 5 },
    };
    const covPt = {
      kind: 'snapshot', snapshot_id: 'ref:v1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'measured', current_status: 'measured', unit: 'lines', series_key: 'cov-v1',
      payload: { measure: 'lines', covered: 75, eligible: 100, emitted_source_files: 10, eligible_source_files: 10, source_inventory: 'exported-only' },
    };
    const unsupported = {
      kind: 'snapshot', status: 'unsupported', current_status: 'unsupported', reason: 'unsupported-tool',
      observed_at: NOW, collected_at: NOW, payload: null,
    };
    const history = {
      repo_owner: 'Magnus-Gille',
      repo_name: 'sagascript',
      window_days: 90,
      since: '2026-09-30T12:00:00.000Z',
      as_of: NOW,
      retention_months: 6,
      slots: [
        { slot_ref: 'ref:s1', metric: 'complex_functions', scope: 'rust-core', latest: complexPt, points: [complexPt] },
        { slot_ref: 'ref:s2', metric: 'unused_candidates', scope: 'rust-core', latest: unsupported, points: [unsupported] },
        { slot_ref: 'ref:s3', metric: 'coverage', scope: 'rust-core', latest: covPt, points: [covPt] },
        { slot_ref: 'ref:s4', metric: 'ci_first_attempt', scope: 'rust-core', latest: unsupported, points: [unsupported] },
        { slot_ref: 'ref:s5', metric: 'confirmed_regressions', scope: 'rust-core', latest: unsupported, points: [unsupported] },
      ],
    };
    const view = buildCodeHealthView({
      repoName: 'sagascript',
      days: 90,
      module: 'rust-core',
      objectiveHistory: history,
      subjective: emptySubjective(),
      now: new Date(NOW),
    });
    const html = codeHealthPage('v', view);
    const rackMatch = html.match(/<div class="rack" data-cols="(\d+|many)">([\s\S]*?)<\/div>\s*<div class="duo">/);
    assert.ok(rackMatch, 'rack should render with data-cols');
    assert.equal(rackMatch[1], '2', 'rust-core should show only the 2 supported scopes');
    const rackHtml = rackMatch[2];
    assert.match(rackHtml, /Complex functions/);
    assert.match(rackHtml, /Test coverage/);
    assert.doesNotMatch(rackHtml, /Unused candidates|CI first attempt|Confirmed regressions|unsupported/);
    // Full evidence below <details class="more"> still keeps all 5 core metrics
    assert.equal(view.objective.length, 5);
    assert.match(html, /Unsupported/);
  });

  it('renders custom repo- and area-specific metrics in scopes, revision log, and trend charts', () => {
    const clippyOld = customPoint({ id: 'cl1', at: '2026-12-10T12:00:00Z', value: 50, baseline: 50, details: { warnings: 50 }, commit: 'b'.repeat(40) });
    const clippyNew = customPoint({ id: 'cl2', at: NOW, value: 42, baseline: 50, details: { warnings: 42 } });
    const driftOld = customPoint({ id: 'dr1', at: '2026-12-10T12:00:00Z', value: 7, unit: 'exceptions', series: 'dr-v1', commit: 'b'.repeat(40) });
    const driftNew = customPoint({ id: 'dr2', at: NOW, value: 9, unit: 'exceptions', series: 'dr-v1' });
    const ciP50 = customPoint({ id: 'ci1', at: NOW, value: 14.5, unit: 'min', series: 'p50-v1' });

    const history = {
      repo_owner: 'Magnus-Gille',
      repo_name: 'sagascript',
      window_days: 90,
      since: '2026-09-30T12:00:00.000Z',
      as_of: NOW,
      retention_months: 6,
      slots: [
        {
          slot_ref: 'ref:slot-rust-clippy',
          metric: 'clippy_policy_debt',
          custom: true,
          label: 'Clippy policy debt',
          short_label: 'clippy',
          help: 'Policy lints against baseline.',
          unit: 'lints',
          direction: 'lower_is_better',
          scope: 'rust-core',
          latest: clippyNew,
          points: [clippyOld, clippyNew],
        },
        {
          slot_ref: 'ref:slot-rust-drift',
          metric: 'architecture_drift',
          custom: true,
          label: 'Architecture drift',
          short_label: 'drift',
          help: 'Known architecture exceptions.',
          unit: 'exceptions',
          direction: 'neutral',
          scope: 'rust-core',
          latest: driftNew,
          points: [driftOld, driftNew],
        },
        {
          slot_ref: 'ref:slot-ci-p50',
          metric: 'pr_ci_wall_time_p50',
          custom: true,
          label: 'PR CI wall time p50',
          short_label: 'ci p50',
          help: 'Rolling median wall time.',
          unit: 'min',
          direction: 'lower_is_better',
          scope: 'ci-release',
          latest: ciP50,
          points: [ciP50],
        },
      ],
    };

    const rustView = buildCodeHealthView({
      repoName: 'sagascript',
      days: 90,
      module: 'rust-core',
      objectiveHistory: history,
      subjective: emptySubjective(),
      now: new Date(NOW),
    });
    const rustHtml = codeHealthPage('v', rustView);
    const rackMatch = rustHtml.match(/<div class="rack" data-cols="(\d+|many)">([\s\S]*?)<\/div>\s*<div class="duo">/);
    assert.ok(rackMatch);
    assert.equal(rackMatch[1], '2', 'rust-core shows its 2 custom scopes and does not include ci-release custom scope');
    assert.match(rackMatch[2], /Clippy policy debt/);
    assert.match(rackMatch[2], /Architecture drift/);
    assert.doesNotMatch(rackMatch[2], /PR CI wall time p50/);
    // lower_is_better: 50 -> 42 is better (is-ok)
    assert.match(rackMatch[2], /−8 better/);
    // neutral direction: 7 -> 9 is neutral (muted / change, not better/worse)
    assert.match(rackMatch[2], /\+2 change/);
    // Revision log uses short_label headers
    assert.match(rustHtml, /<th scope="col">clippy<\/th><th scope="col">drift<\/th>/);
    // Full evidence renders custom payload baseline & delta
    assert.match(rustHtml, /Delta vs baseline/);
    assert.match(rustHtml, /-8/);

    const ciView = buildCodeHealthView({
      repoName: 'sagascript',
      days: 90,
      module: 'ci-release',
      objectiveHistory: history,
      subjective: emptySubjective(),
      now: new Date(NOW),
    });
    const ciHtml = codeHealthPage('v', ciView);
    const ciRack = ciHtml.match(/<div class="rack" data-cols="(\d+|many)">([\s\S]*?)<\/div>\s*<div class="duo">/);
    assert.ok(ciRack);
    assert.equal(ciRack[1], '1');
    assert.match(ciRack[2], /PR CI wall time p50/);
    assert.match(ciRack[2], /14\.5<\/b><small>min<\/small>/);
  });

  it('renders 5 additional quality metrics in a secondary strip below the 5 core gauges without crowding the top row (HEIM-134)', () => {
    const coreComplex = {
      kind: 'snapshot', snapshot_id: 'ref:c1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'measured', current_status: 'measured', unit: 'functions', series_key: 'cx-v1',
      payload: { threshold: 10, eligible_functions: 120, above_threshold_functions: 6 },
    };
    const coreUnused = {
      kind: 'snapshot', snapshot_id: 'ref:u1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'measured', current_status: 'measured', unit: 'candidates', series_key: 'un-v1',
      payload: { candidate_count: 8, validated_count: 0, false_positive_count: 0, uncertain_count: 8, graph_status: 'unqualified' },
    };
    const coreCoverage = {
      kind: 'snapshot', snapshot_id: 'ref:v1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'measured', current_status: 'measured', unit: 'lines', series_key: 'cov-v1',
      payload: { measure: 'lines', covered: 820, eligible: 1000, emitted_source_files: 40, eligible_source_files: 40, source_inventory: 'exported-only' },
    };
    const coreCi = {
      kind: 'snapshot', snapshot_id: 'ref:ci1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'measured', current_status: 'measured', unit: 'runs', series_key: 'ci-v1',
      payload: { expected_run_count: 10, window_start: '2026-12-01T00:00:00Z', window_end: NOW, runs: Array.from({ length: 10 }, () => ({ overall_conclusion: 'success' })) },
    };
    const coreRegr = {
      kind: 'snapshot', snapshot_id: 'ref:rg1', commit: COMMIT, observed_at: NOW, collected_at: NOW,
      status: 'unknown', current_status: 'unknown', reason: 'not-collected', payload: null,
    };

    const extraMetrics = [
      {
        slot_ref: 'ref:slot-review-findings',
        metric: 'review_findings',
        custom: true,
        label: 'Pre-merge review findings',
        short_label: 'review',
        help: 'P0/P1/P2 findings per PR before merge.',
        unit: 'findings/PR',
        direction: 'lower_is_better',
        latest: customPoint({ id: 'rf2', at: NOW, value: 1.4, unit: 'findings/PR', series: 'rf-v1', details: { p0: 0, p1: 3, p2: 11, prs_reviewed: 10 } }),
        points: [
          customPoint({ id: 'rf1', at: '2026-12-10T12:00:00Z', value: 2.2, unit: 'findings/PR', series: 'rf-v1', commit: 'b'.repeat(40) }),
          customPoint({ id: 'rf2', at: NOW, value: 1.4, unit: 'findings/PR', series: 'rf-v1', details: { p0: 0, p1: 3, p2: 11, prs_reviewed: 10 } }),
        ],
      },
      {
        slot_ref: 'ref:slot-hotspots',
        metric: 'hotspots',
        custom: true,
        label: 'Hotspots',
        short_label: 'hotspots',
        help: 'Files above churn x complexity threshold.',
        unit: 'files',
        direction: 'lower_is_better',
        latest: customPoint({ id: 'hs1', at: NOW, value: 4, unit: 'files', series: 'hs-v1', details: { max_score: 184, p95_score: 92 } }),
        points: [customPoint({ id: 'hs1', at: NOW, value: 4, unit: 'files', series: 'hs-v1', details: { max_score: 184, p95_score: 92 } })],
      },
      {
        slot_ref: 'ref:slot-god-files',
        metric: 'god_files',
        custom: true,
        label: 'God-files (>1000 LOC)',
        short_label: 'god-files',
        help: 'Source files exceeding 1,000 lines.',
        unit: 'files',
        direction: 'lower_is_better',
        latest: customPoint({ id: 'gf1', at: NOW, value: 3, unit: 'files', series: 'gf-v1', details: { max_lines: 1840, p95_lines: 780 } }),
        points: [customPoint({ id: 'gf1', at: NOW, value: 3, unit: 'files', series: 'gf-v1', details: { max_lines: 1840, p95_lines: 780 } })],
      },
      {
        slot_ref: 'ref:slot-test-speed',
        metric: 'test_suite_duration',
        custom: true,
        label: 'Test suite duration',
        short_label: 'test p50',
        help: 'Median CI test duration and flaky rate.',
        unit: 's',
        direction: 'lower_is_better',
        latest: customPoint({ id: 'ts1', at: NOW, value: 94.5, unit: 's', series: 'ts-v1', details: { p95_seconds: 142, flaky_rate_pct: 1.5 } }),
        points: [customPoint({ id: 'ts1', at: NOW, value: 94.5, unit: 's', series: 'ts-v1', details: { p95_seconds: 142, flaky_rate_pct: 1.5 } })],
      },
      {
        slot_ref: 'ref:slot-coupling',
        metric: 'module_coupling',
        custom: true,
        label: 'Circular dependencies',
        short_label: 'cycles',
        help: 'Circular import cycles and module fan-in/fan-out.',
        unit: 'cycles',
        direction: 'lower_is_better',
        latest: { kind: 'snapshot', status: 'unknown', current_status: 'unknown', reason: 'not-collected', observed_at: NOW, collected_at: NOW, payload: null },
        points: [],
      },
    ];

    const coreOnlyHistory = {
      repo_owner: 'Magnus-Gille',
      repo_name: 'gille-inference',
      window_days: 90,
      since: '2026-09-30T12:00:00.000Z',
      as_of: NOW,
      retention_months: 6,
      slots: [
        { slot_ref: 'ref:slot-complex-functions', metric: 'complex_functions', latest: coreComplex, points: [coreComplex] },
        { slot_ref: 'ref:slot-unused-candidates', metric: 'unused_candidates', latest: coreUnused, points: [coreUnused] },
        { slot_ref: 'ref:slot-coverage', metric: 'coverage', latest: coreCoverage, points: [coreCoverage] },
        { slot_ref: 'ref:slot-ci-first-attempt', metric: 'ci_first_attempt', latest: coreCi, points: [coreCi] },
        { slot_ref: 'ref:slot-confirmed-regressions', metric: 'confirmed_regressions', latest: coreRegr, points: [coreRegr] },
      ],
    };

    // Repo without custom metrics omits the secondary strip cleanly.
    const coreOnlyView = buildCodeHealthView({
      repoName: 'gille-inference',
      days: 90,
      objectiveHistory: coreOnlyHistory,
      subjective: emptySubjective(),
      now: new Date(NOW),
    });
    const coreOnlyHtml = codeHealthPage('v', coreOnlyView);
    assert.doesNotMatch(coreOnlyHtml, /class="ch-extra"/);
    assert.doesNotMatch(coreOnlyHtml, /Additional quality metrics/);

    // Repo with 5 core + 5 additional metrics keeps top row at 5 and renders a secondary strip below.
    const fullView = buildCodeHealthView({
      repoName: 'gille-inference',
      days: 90,
      objectiveHistory: { ...coreOnlyHistory, slots: [...coreOnlyHistory.slots, ...extraMetrics] },
      subjective: emptySubjective(),
      now: new Date(NOW),
    });
    const fullHtml = codeHealthPage('v', fullView);
    const primaryMatch = fullHtml.match(/<div class="rack" data-cols="(\d+|many)">([\s\S]*?)<\/div>\s*<section class="ch-extra"/);
    assert.ok(primaryMatch, 'primary rack should precede secondary strip');
    assert.equal(primaryMatch[1], '5', 'top row stays at 5 core gauges');
    assert.match(primaryMatch[2], /Complex functions/);
    assert.doesNotMatch(primaryMatch[2], /Pre-merge review findings|Hotspots|God-files/);

    const extraMatch = fullHtml.match(/<section class="ch-extra" aria-label="Additional quality metrics">[\s\S]*?<div class="rack is-secondary" data-cols="(\d+|many)">([\s\S]*?)<\/div><\/section>\s*<div class="duo">/);
    assert.ok(extraMatch, 'secondary strip should render below top rack and above duo');
    assert.equal(extraMatch[1], '5', 'secondary strip renders all 5 additional quality metrics');
    assert.match(extraMatch[2], /Pre-merge review findings/);
    assert.match(extraMatch[2], /−0\.8 better/);
    assert.match(extraMatch[2], /Hotspots/);
    assert.match(extraMatch[2], /God-files/);
    assert.match(extraMatch[2], /Test suite duration/);
    assert.match(extraMatch[2], /94\.5<\/b><small>s<\/small>/);
    assert.match(extraMatch[2], /Circular dependencies/);
    assert.match(extraMatch[2], /<p class="muted">unknown<\/p>/);

    // Objective measurements remain strictly separated from subjective worker observations (changeability-1.0).
    assert.match(fullHtml, /observations --rubric changeability-1\.0/);
    assert.match(fullHtml, /Worker opinion\. Never combined with the measurements\./);
    // Bounded detail fields render in full evidence.
    assert.match(fullHtml, /Max lines/);
    assert.match(fullHtml, /1840/);
    assert.match(fullHtml, /Flaky rate pct/);
  });
});
