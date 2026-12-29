'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { REPOSITORIES, EXPECTED_SLOTS, sourceBranch } = require('../src/code-health/registry');
const { parseObjectiveArtifact } = require('../src/code-health/artifact');
const { validateTransportMetadata } = require('../src/code-health/objective-collector');

const SHA = 'e9cc76f36c27241db6dc3cbdf3d0a39aedd460e6';
const RUN_ID = 123;
const NOW = '2026-12-27T20:00:00Z';
const SLOTS = [
  ['unused_candidates', 'ref:slot-unused-candidates', 'candidates'],
  ['coverage', 'ref:slot-coverage', 'lines'],
  ['ci_first_attempt', 'ref:slot-ci-first-attempt', 'runs'],
  ['confirmed_regressions', 'ref:slot-confirmed-regressions', 'regressions'],
];

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name);
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const crc = crc32(body);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    localParts.push(local, body);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(0x81a40000, 38);
    central.writeUInt32LE(localOffset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);
    localOffset += local.length + body.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

// Mirrors the tokenatlas producer (scripts/code_health/produce.py): only complex_functions is measured.
function tokenatlasBundle({ runRefSuffix = 'complexity', runIdValue = RUN_ID, attemptValue = 1, measureAll = false, unusedSuffix = 'vulture', coverageSuffix = 'coverage', ciSource = false } = {}) {
  const runRef = `ref:collection-gha-${RUN_ID}-attempt-1-${runRefSuffix}`;
  const digest = (c) => ({ algorithm: 'sha256', value: c.repeat(64) });
  const metrics = {
    complex_functions: {
      slot_ref: 'ref:slot-complex-functions', status: 'measured', observed_at: NOW, unit: 'functions',
      source: {
        run_ref: runRef, attempt: 1, tool: { name: 'python-ast-complexity', version: 'ast-3.12' },
        language: 'python', platform: 'linux-x64', feature_refs: [], metric_version: 'objective-metrics-v1',
        scope_version: 'py-package-functions-v1', config_digest: digest('a'), scope_digest: digest('b'),
      },
      population: { included_refs: ['ref:inventory-python-functions'], excluded_refs: ['ref:scope-tests-and-lambdas'] },
      payload: { algorithm: 'cyclomatic-complexity-v1', threshold: 15, eligible_functions: 100, above_threshold_functions: 7 },
      reason: null,
    },
  };
  for (const [metric, slotRef, unit] of SLOTS) {
    metrics[metric] = { slot_ref: slotRef, status: 'unknown', reason: 'not-collected', observed_at: NOW, unit, source: null, population: null, payload: null };
  }
  const refs = {};
  const sourceFor = (suffix, tool, metricVersion, scopeVersion) => ({
    run_ref: `ref:collection-gha-${RUN_ID}-attempt-1-${suffix}`, attempt: 1, tool,
    language: 'python', platform: 'linux-x64', feature_refs: [], metric_version: metricVersion,
    scope_version: scopeVersion, config_digest: digest('c'), scope_digest: digest('d'),
  });
  if (measureAll) {
    const unusedSource = sourceFor(unusedSuffix, { name: 'vulture', version: '2.16' }, 'unused-candidates-v1', 'py-vulture-unqualified-v1');
    metrics.unused_candidates = {
      slot_ref: 'ref:slot-unused-candidates', status: 'measured', observed_at: NOW, unit: 'candidates', source: unusedSource,
      population: { included_refs: ['ref:inventory-python-unused'], excluded_refs: [] },
      payload: { graph_status: 'unqualified', candidate_count: 5, validated_count: 0, false_positive_count: 0, uncertain_count: 5, owner_validation_refs: [], graph_qualification_ref: null },
      reason: null,
    };
    const coverageSource = sourceFor(coverageSuffix, { name: 'coverage-py', version: '7.18.1' }, 'coverage-lines-v1', 'py-package-lines-v1');
    metrics.coverage = {
      slot_ref: 'ref:slot-coverage', status: 'measured', observed_at: NOW, unit: 'lines', source: coverageSource,
      population: { included_refs: ['ref:inventory-python-coverage'], excluded_refs: ['ref:scope-tests'] },
      payload: { profile_refs: ['ref:coverage-profile-clean'], measure: 'lines', covered: 80, eligible: 100, emitted_source_files: 3, eligible_source_files: 3, includes_inline_tests: false, clean_profiles: true, source_inventory: 'complete-declared-inventory' },
      reason: null,
    };
    metrics.ci_first_attempt = { slot_ref: 'ref:slot-ci-first-attempt', status: 'unsupported', reason: 'unsupported-tool', observed_at: NOW, unit: 'runs', source: null, population: null, payload: null };
    for (const ref of ['ref:inventory-python-unused', 'ref:inventory-python-coverage', 'ref:scope-tests', 'ref:coverage-profile-clean']) refs[ref] = { kind: 'artifact-file', path: 'evidence/complexity.json' };
    refs[unusedSource.run_ref] = { kind: 'github-run', run_id: RUN_ID, attempt: 1 };
    refs[coverageSource.run_ref] = { kind: 'github-run', run_id: RUN_ID, attempt: 1 };
  }
  if (ciSource) {
    metrics.ci_first_attempt = { ...metrics.ci_first_attempt, status: 'unsupported', reason: 'unsupported-tool', source: sourceFor('ci', { name: 'github-actions-api', version: '2022-11-28' }, 'ci-first-attempt-v1', 'ci-first-attempt-unsupported-v1') };
    refs[metrics.ci_first_attempt.source.run_ref] = { kind: 'github-run', run_id: RUN_ID, attempt: 1 };
  }
  Object.assign(refs, {
    'ref:slot-complex-functions': { kind: 'artifact-file', path: 'evidence/complexity.json' },
    'ref:inventory-python-functions': { kind: 'artifact-file', path: 'evidence/complexity.json' },
    'ref:scope-tests-and-lambdas': { kind: 'artifact-file', path: 'evidence/complexity.json' },
    [runRef]: { kind: 'github-run', run_id: runIdValue, attempt: attemptValue },
  });
  for (const [, slotRef] of SLOTS) refs[slotRef] = { kind: 'artifact-file', path: 'evidence/complexity.json' };
  return zipStored([
    ['manifest.json', JSON.stringify({
      contract_version: '1.0', repo_owner: 'Magnus-Gille', repo_name: 'tokenatlas', commit_sha: SHA,
      snapshots: ['snapshots/objective.json'], evidence_index: 'evidence-index.json',
    })],
    ['evidence-index.json', JSON.stringify({ version: '1.0', refs })],
    ['snapshots/objective.json', JSON.stringify({
      contract_version: '1.0', snapshot_id: `ref:snap-20261227-${SHA.slice(0, 8)}-${RUN_ID}-1`,
      supersedes_ref: null, correction_ref: null, repository: { owner: 'Magnus-Gille', name: 'tokenatlas' },
      commit: SHA, observed_at: NOW, metrics,
    })],
    ['evidence/complexity.json', JSON.stringify({ algorithm: 'cyclomatic-complexity-v1', threshold: 15, files: 3, eligible_functions: 100, above_threshold_functions: 7 })],
  ]);
}

const provenance = { repositoryOwner: 'Magnus-Gille', repositoryName: 'tokenatlas', headSha: SHA, runId: RUN_ID, attempt: 1 };

describe('tokenatlas code-health registration', () => {
  it('is registered with nine slots (5 core + 4 custom) and master as its default branch', () => {
    const source = REPOSITORIES.find((item) => item.name === 'tokenatlas');
    assert.equal(source.workflowPath, '.github/workflows/code-health.yml');
    assert.equal(sourceBranch(source), 'master');
    const slots = EXPECTED_SLOTS.get('tokenatlas').slots;
    assert.equal(slots.length, 9);
    const customNames = slots.filter((s) => s.custom === true).map((s) => s.metric);
    assert.deepEqual(customNames, [
      'silent_except_count',
      'type_annotation_coverage',
      'module_boundary_debt',
      'non_python_surface_health',
    ]);
  });

  it('keeps main as the default branch of the other repositories', () => {
    for (const name of ['gille-inference', 'sagascript']) {
      assert.equal(sourceBranch(REPOSITORIES.find((item) => item.name === name)), 'main');
    }
  });

  it('admits a transport run from master only for tokenatlas', () => {
    const source = REPOSITORIES.find((item) => item.name === 'tokenatlas');
    const candidate = (branch) => ({
      workflow: { path: source.workflowPath },
      run: { repository_owner: 'Magnus-Gille', repository_name: 'tokenatlas', branch, event: 'schedule', status: 'completed', id: RUN_ID, attempt: 1, head_sha: SHA, created_at: NOW },
      artifact: { id: 9, name: 'code-health-v1', size_in_bytes: 1000, created_at: NOW, workflow_run_id: RUN_ID, workflow_run_attempt: 1 },
    });
    assert.equal(validateTransportMetadata(candidate('master'), source).runId, RUN_ID);
    assert.throws(() => validateTransportMetadata(candidate('main'), source), /source gate/);
  });
});

describe('tokenatlas artifact admission', () => {
  it('parses the producer bundle with only complex_functions measured', async () => {
    const parsed = await parseObjectiveArtifact(tokenatlasBundle(), provenance);
    const metrics = parsed.snapshots[0].metrics;
    assert.equal(metrics.complex_functions.status, 'measured');
    for (const [metric] of SLOTS) assert.equal(metrics[metric].status, 'unknown');
  });

  it('parses measured unused_candidates (vulture) and coverage with ci_first_attempt unsupported', async () => {
    const parsed = await parseObjectiveArtifact(tokenatlasBundle({ measureAll: true }), provenance);
    const metrics = parsed.snapshots[0].metrics;
    assert.equal(metrics.unused_candidates.status, 'measured');
    assert.equal(metrics.coverage.status, 'measured');
    assert.equal(metrics.ci_first_attempt.status, 'unsupported');
    assert.equal(metrics.confirmed_regressions.status, 'unknown');
  });

  it('rejects the wrong run-reference suffix for unused_candidates and coverage', async () => {
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ measureAll: true, unusedSuffix: 'knip' }), provenance), /not bound to authenticated workflow run/);
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ measureAll: true, coverageSuffix: 'cov' }), provenance), /not bound to authenticated workflow run/);
  });

  it('rejects a source on ci_first_attempt, which has no registered suffix', async () => {
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ ciSource: true }), provenance), /not bound to authenticated workflow run/);
  });

  it('rejects a run reference that is not bound to the authenticated run', async () => {
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ runRefSuffix: 'knip' }), provenance), /not bound to authenticated workflow run/);
  });

  it('rejects a GitHub run evidence entry whose run_id is a string', async () => {
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ runIdValue: String(RUN_ID) }), provenance), /GitHub run evidence is malformed/);
  });

  it('rejects GitHub run evidence that names a different run_id than the authenticated run', async () => {
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ runIdValue: RUN_ID + 1 }), provenance), /GitHub run evidence is not bound to the authenticated workflow run/);
  });

  it('rejects GitHub run evidence that names a different attempt than the authenticated run', async () => {
    await assert.rejects(parseObjectiveArtifact(tokenatlasBundle({ attemptValue: 2 }), provenance), /GitHub run evidence is not bound to the authenticated workflow run/);
  });

  it('admits the 4 tokenatlas custom metrics in custom_metrics bound to ref:github-run-<id>-attempt-<n>', async () => {
    const customRunRef = `ref:github-run-${RUN_ID}-attempt-1`;
    const digest = (c) => ({ algorithm: 'sha256', value: c.repeat(64) });
    const baseMetrics = {
      complex_functions: {
        slot_ref: 'ref:slot-complex-functions', status: 'measured', observed_at: NOW, unit: 'functions',
        source: {
          run_ref: `ref:collection-gha-${RUN_ID}-attempt-1-complexity`, attempt: 1,
          tool: { name: 'python-ast-complexity', version: 'ast-3.12' },
          language: 'python', platform: 'linux-x64', feature_refs: [], metric_version: 'objective-metrics-v1',
          scope_version: 'py-package-functions-v1', config_digest: digest('a'), scope_digest: digest('b'),
        },
        population: { included_refs: ['ref:inventory-python-functions'], excluded_refs: [] },
        payload: { algorithm: 'cyclomatic-complexity-v1', threshold: 15, eligible_functions: 100, above_threshold_functions: 7 },
        reason: null,
      },
    };
    for (const [metric, slotRef, unit] of SLOTS) {
      baseMetrics[metric] = { slot_ref: slotRef, status: 'unknown', reason: 'not-collected', observed_at: NOW, unit, source: null, population: null, payload: null };
    }
    const customMetrics = {
      silent_except_count: {
        slot_ref: 'ref:slot-silent-except-count', status: 'measured', observed_at: NOW, unit: 'handlers',
        source: {
          run_ref: customRunRef, attempt: 1, tool: { name: 'python-ast-excepts', version: 'ast-3.12' },
          language: 'python', platform: 'linux-x64', feature_refs: [], metric_version: 'custom-v1',
          scope_version: 'py-package-excepts-v1', config_digest: digest('e'), scope_digest: digest('f'),
        },
        population: { included_refs: ['ref:inventory-python-functions'], excluded_refs: [] },
        payload: { value: 12 },
        reason: null,
      },
      type_annotation_coverage: {
        slot_ref: 'ref:slot-type-annotation-coverage', status: 'measured', observed_at: NOW, unit: 'functions',
        source: {
          run_ref: customRunRef, attempt: 1, tool: { name: 'python-ast-annotations', version: 'ast-3.12' },
          language: 'python', platform: 'linux-x64', feature_refs: [], metric_version: 'custom-v1',
          scope_version: 'py-package-annotations-v1', config_digest: digest('e'), scope_digest: digest('f'),
        },
        population: { included_refs: ['ref:inventory-python-functions'], excluded_refs: [] },
        payload: { value: 85, denominator: 100 },
        reason: null,
      },
      module_boundary_debt: {
        slot_ref: 'ref:slot-module-boundary-debt', status: 'measured', observed_at: NOW, unit: 'findings',
        source: {
          run_ref: customRunRef, attempt: 1, tool: { name: 'python-ast-boundaries', version: 'ast-3.12' },
          language: 'python', platform: 'linux-x64', feature_refs: [], metric_version: 'custom-v1',
          scope_version: 'py-package-boundaries-v1', config_digest: digest('e'), scope_digest: digest('f'),
        },
        population: { included_refs: ['ref:inventory-python-functions'], excluded_refs: [] },
        payload: { value: 4 },
        reason: null,
      },
      non_python_surface_health: {
        slot_ref: 'ref:slot-non-python-surface-health', status: 'measured', observed_at: NOW, unit: 'functions',
        source: {
          run_ref: customRunRef, attempt: 1, tool: { name: 'js-ts-complexity', version: '1.0' },
          language: 'javascript', platform: 'linux-x64', feature_refs: [], metric_version: 'custom-v1',
          scope_version: 'js-ts-surface-functions-v1', config_digest: digest('e'), scope_digest: digest('f'),
        },
        population: { included_refs: ['ref:inventory-python-functions'], excluded_refs: [] },
        payload: { value: 3 },
        reason: null,
      },
    };
    const refs = {
      'ref:slot-complex-functions': { kind: 'artifact-file', path: 'evidence/complexity.json' },
      'ref:slot-silent-except-count': { kind: 'artifact-file', path: 'evidence/complexity.json' },
      'ref:slot-type-annotation-coverage': { kind: 'artifact-file', path: 'evidence/complexity.json' },
      'ref:slot-module-boundary-debt': { kind: 'artifact-file', path: 'evidence/complexity.json' },
      'ref:slot-non-python-surface-health': { kind: 'artifact-file', path: 'evidence/complexity.json' },
      'ref:inventory-python-functions': { kind: 'artifact-file', path: 'evidence/complexity.json' },
      [`ref:collection-gha-${RUN_ID}-attempt-1-complexity`]: { kind: 'github-run', run_id: RUN_ID, attempt: 1 },
      [customRunRef]: { kind: 'github-run', run_id: RUN_ID, attempt: 1 },
    };
    for (const [, slotRef] of SLOTS) refs[slotRef] = { kind: 'artifact-file', path: 'evidence/complexity.json' };
    const bundle = zipStored([
      ['manifest.json', JSON.stringify({
        contract_version: '1.0', repo_owner: 'Magnus-Gille', repo_name: 'tokenatlas', commit_sha: SHA,
        snapshots: ['snapshots/objective.json'], evidence_index: 'evidence-index.json',
      })],
      ['evidence-index.json', JSON.stringify({ version: '1.0', refs })],
      ['snapshots/objective.json', JSON.stringify({
        contract_version: '1.0', snapshot_id: `ref:snap-20261229-${SHA.slice(0, 8)}-${RUN_ID}-1`,
        supersedes_ref: null, correction_ref: null, repository: { owner: 'Magnus-Gille', name: 'tokenatlas' },
        commit: SHA, observed_at: NOW, metrics: baseMetrics, custom_metrics: customMetrics,
      })],
      ['evidence/complexity.json', JSON.stringify({ algorithm: 'cyclomatic-complexity-v1', threshold: 15, files: 3, eligible_functions: 100, above_threshold_functions: 7 })],
    ]);
    const parsed = await parseObjectiveArtifact(bundle, provenance);
    assert.equal(parsed.snapshots[0].custom_metrics.silent_except_count.status, 'measured');
    assert.equal(parsed.snapshots[0].custom_metrics.type_annotation_coverage.status, 'measured');
    assert.equal(parsed.snapshots[0].custom_metrics.module_boundary_debt.status, 'measured');
    assert.equal(parsed.snapshots[0].custom_metrics.non_python_surface_health.status, 'measured');
  });
});
