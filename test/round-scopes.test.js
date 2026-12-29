'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { roundScopes } = require('../src/render/round-scopes');

const METRICS = [['complex_functions', 'Complex functions'], ['unused_candidates', 'Unused candidates'], ['coverage', 'Test coverage'], ['ci_first_attempt', 'CI first attempt'], ['confirmed_regressions', 'Confirmed regressions']];
const point = (at, value, extra = {}) => ({ at, value, unit: '', min: null, max: null, lowerIsBetter: true, display: String(value), revision: 'abcdef12', segment: 0, ...extra });
const slot = (module, series, extra = {}) => ({ module, moduleLabel: module, status: series.length ? 'measured' : 'unsupported', reason: series.length ? null : 'The registered tool does not support this scope.', value: 'x', series, ...extra });

function view(objective, filters = {}) {
  return {
    repository: { name: 'sagascript' }, repositories: [{ name: 'sagascript', label: 'SagaScript', short: 'SAGA' }],
    period: { requestedDays: 90, since: '2026-10-01T00:00:00.000Z', asOf: '2026-12-27T00:00:00.000Z' }, filters: { module: 'all', periods: [30, 90], ...filters },
    objective: METRICS.map(([id, label]) => ({ id, label, slots: objective[id] || [] })),
    subjective: { rubric: 'r', helpfulFriction: { locate: { helpful: 2, friction: 1 }, understand: { helpful: 0, friction: 0 }, verify: { helpful: 0, friction: 0 } }, recurrentModules: [], workerSamples: 3, observationOccurrences: 3, conflictedOccurrences: 0 },
  };
}

describe('roundScopes', () => {
  it('draws only applicable scopes for the selected code area, hiding unsupported slots (HEIM-133)', () => {
    const areas = ['rust-core', 'rust-cli', 'typescript'];
    const objective = {
      complex_functions: areas.map((a) => slot(a, a === 'rust-cli' ? [point('2026-12-01T00:00:00.000Z', 4)] : [])),
      coverage: areas.map((a) => slot(a, a === 'rust-cli' ? [point('2026-12-01T00:00:00.000Z', 72, { unit: '%', lowerIsBetter: false })] : [])),
      unused_candidates: areas.map((a) => slot(a, [])),
      ci_first_attempt: areas.map((a) => slot(a, [])),
      confirmed_regressions: areas.map((a) => slot(a, [])),
    };
    const html = roundScopes(view(objective));
    assert.equal(html.match(/class="rs t-/g).length, 2);
    assert.match(html, /class="rack" data-cols="2"/);
    assert.match(html, /aria-current="true">rust-cli</);                  // the area that has evidence
    assert.match(roundScopes(view(objective, { module: 'typescript' })), /aria-current="true">typescript</);
  });

  it('keeps the other areas on offer after one is selected, and keeps the cohort filter', () => {
    const { buildCodeHealthView } = require('../src/render/code-health');
    const built = buildCodeHealthView({
      repoName: 'sagascript', days: 90, now: '2026-12-27T00:00:00Z', module: 'typescript', cohort: 'model-a', subjectiveCohorts: ['model-a'],
      objectiveHistory: { as_of: '2026-12-27T00:00:00Z', slots: ['rust-core', 'typescript'].map((scope) => ({ slot_ref: `coverage:${scope}`, metric: 'coverage', scope, latest: null, points: [] })) },
    });
    const html = roundScopes(built);
    assert.equal(html.match(/class="opt"/g).length, 2);
    assert.match(html, /aria-current="true">typescript</);
    assert.match(html, /module=rust-core&amp;cohort=model-a|cohort=model-a&amp;module=rust-core/);
    assert.equal(built.objective.find((m) => m.id === 'coverage').slots.length, 1);   // the evidence below stays filtered
  });

  it('says why a value is missing instead of drawing a zero', () => {
    const html = roundScopes(view({ coverage: [slot('repository', [])] }));
    assert.match(html, /does not support this scope/);
    assert.match(html, /not registered/);
    assert.match(html, /No measured point is retained/);
    assert.doesNotMatch(html, /NaN|undefined|Infinity/);
  });

  it('measures change inside the current series and lifts the pen between series', () => {
    const html = roundScopes(view({ unused_candidates: [slot('repository', [point('2026-10-10T00:00:00.000Z', 40), point('2026-11-10T00:00:00.000Z', 20, { segment: 1 }), point('2026-12-10T00:00:00.000Z', 17, { segment: 1 })])] }));
    assert.match(html, />−3 better</);
    assert.match(html, /class="rs-l" d="M[^"L]+M[^"]+L[^"]+"/);
    assert.match(html, /class="rs-k"/);
  });

  it('keeps the unqualified-graph label and claims no improvement for unused candidates (HEIM-119)', () => {
    const pts = [point('2026-11-10T00:00:00.000Z', 20, { graphStatus: 'unqualified' }), point('2026-12-10T00:00:00.000Z', 17, { graphStatus: 'unqualified' })];
    const html = roundScopes(view({ unused_candidates: [slot('repository', pts, { value: '17 candidates · unqualified graph' })] }));
    assert.match(html, />17 candidates · unqualified graph<\/p>/);
    assert.match(html, />−3 raw change, unqualified graph</);
    assert.doesNotMatch(html, /better|worse|is-ok|is-warn/);
    const qualified = roundScopes(view({ unused_candidates: [slot('repository', pts.map((p) => ({ ...p, graphStatus: 'qualified' })), { value: '17 candidates · qualified graph' })] }));
    assert.match(qualified, />−3 better</);
  });

  it('draws a single point without a trend', () => {
    const html = roundScopes(view({ coverage: [slot('repository', [point('2026-12-10T00:00:00.000Z', 71, { unit: '%', lowerIsBetter: false })])] }));
    assert.match(html, /one point in this series/);
    assert.doesNotMatch(html, /NaN/);
  });

  it('escapes producer text', () => {
    const html = roundScopes(view({ coverage: [slot('repository', [point('2026-12-10T00:00:00.000Z', 71, { revision: '"><img src=x>' })], { value: '<script>1</script>' })] }));
    assert.doesNotMatch(html, /<img|<script/);
  });

  it('terminates safely on Number.MAX_SAFE_INTEGER series values', () => {
    const html = roundScopes(view({
      complex_functions: [slot('repository', [
        point('2026-11-10T00:00:00.000Z', Number.MAX_SAFE_INTEGER),
        point('2026-12-10T00:00:00.000Z', Number.MAX_SAFE_INTEGER),
      ])],
    }));
    assert.match(html, /class="rs-l"/);
    assert.doesNotMatch(html, /NaN|Infinity/);
  });

  it('top-aligns round scope gauges on one horizontal line without staggered padding-top offsets', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'console.css'), 'utf8');
    const rackRule = css.match(/\.rack\s*\{([^}]*)\}/);
    assert.ok(rackRule, '.rack rule must exist');
    assert.match(rackRule[1], /\balign-items\s*:\s*start\b/);
    assert.doesNotMatch(css, /\.rs:nth-child\(/);
  });
});
