'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadContract } = require('../src/code-health/contract');

const GUIDE_PATH = path.join(__dirname, '..', 'docs', 'repo-onboarding.md');

function extractJsonAfterHeading(markdown, heading) {
  const idx = markdown.indexOf(heading);
  assert.ok(idx >= 0, `missing heading: ${heading}`);
  const slice = markdown.slice(idx);
  const match = /```json\n([\s\S]*?)\n```/.exec(slice);
  assert.ok(match, `missing json fence after: ${heading}`);
  return JSON.parse(match[1]);
}

function collectRefs(value, out = new Set()) {
  if (typeof value === 'string' && /^ref:[a-z0-9][a-z0-9-]{0,95}$/.test(value)) out.add(value);
  else if (Array.isArray(value)) for (const item of value) collectRefs(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) collectRefs(item, out);
  return out;
}

describe('docs/repo-onboarding.md producer recipe (HEIM-122)', () => {
  const md = fs.readFileSync(GUIDE_PATH, 'utf8');

  it('documents a valid manifest.json, evidence-index.json, and objective v1 snapshot', async () => {
    const manifest = extractJsonAfterHeading(md, '#### Minimal `manifest.json`');
    const evidenceIndex = extractJsonAfterHeading(md, '#### Minimal `evidence-index.json`');
    const snapshot = extractJsonAfterHeading(md, '#### Minimal `snapshots/objective.json`');

    assert.deepEqual(
      Object.keys(manifest).sort(),
      ['commit_sha', 'contract_version', 'evidence_index', 'repo_name', 'repo_owner', 'snapshots'],
    );
    assert.equal(evidenceIndex.version, '1.0');

    // Every ref:* in snapshot (excluding top-level snapshot_id) must resolve in evidence-index.json
    const refs = new Set();
    for (const [k, v] of Object.entries(snapshot)) {
      if (k !== 'snapshot_id') collectRefs(v, refs);
    }
    const allowedKinds = new Set(['artifact-file', 'source', 'github-run']);
    for (const ref of refs) {
      assert.ok(Object.hasOwn(evidenceIndex.refs, ref), `unresolved ref in documented evidence-index.json: ${ref}`);
      assert.ok(allowedKinds.has(evidenceIndex.refs[ref].kind), `unsupported evidence kind for ${ref}: ${evidenceIndex.refs[ref].kind}`);
    }

    // Documented snapshot must pass the frozen objective v1 contract validator verbatim
    const contract = await loadContract();
    const validation = contract.validateObjective(contract.objectiveSchema, snapshot);
    assert.equal(validation.valid, true, `documented snapshot failed contract validation: ${JSON.stringify(validation.errors)}`);
  });

  it('documents code-health-v1 artifact name and schedule/workflow_dispatch triggers', () => {
    assert.match(md, /name:\s*code-health-v1/);
    assert.match(md, /schedule:/);
    assert.match(md, /workflow_dispatch:/);
  });
});
