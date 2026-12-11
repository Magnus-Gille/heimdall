'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDatabase, getActiveAlerts, getPendingCriticalAlertNotifications } = require('../src/db');
const {
  evaluateWorkflowWatches, loadWorkflowWatches, validateWatches, isPollCycle, newestVerdict,
  failTitle, staleTitle, CATEGORY,
} = require('../src/workflow-watch');

const NOW = Date.parse('2026-12-11T18:00:00Z'); // a poll cycle (multiple of 30 min)
const HOUR = 3600_000;
const iso = (ms) => new Date(ms).toISOString();
const [WATCH] = validateWatches([{
  repo: 'Magnus-Gille/munin-memory', workflow: 'tls-posture.yml', label: 'Munin TLS posture', max_age_hours: 36,
}]).watches;

function run(id, conclusion, createdMs, event = 'schedule', status = 'completed') {
  return {
    id, event, status, conclusion, created_at: iso(createdMs),
    html_url: `https://github.com/Magnus-Gille/munin-memory/actions/runs/${id}`,
  };
}

function fakeFetch(runs, { ok = true, throws = false } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (throws) throw new Error('network down');
    return { ok, json: async () => ({ workflow_runs: runs }) };
  };
  fn.calls = calls;
  return fn;
}

const active = (db) => getActiveAlerts(db).filter((a) => a.category === CATEGORY);

describe('workflow watch config', () => {
  it('validates entries, applies defaults and reports bad ones', () => {
    const { watches, errors } = validateWatches([
      { repo: 'a/b', workflow: 'x.yml', label: 'X', max_age_hours: 2 },
      { repo: 'not a repo', workflow: 'x.yml', label: 'X', max_age_hours: 2 },
      { repo: 'a/b', workflow: '../x', label: 'X', max_age_hours: 2 },
      { repo: 'a/b', workflow: 'x.yml', label: 'X', max_age_hours: 0 },
      { repo: 'a/b', workflow: 'x.yml', label: 'X', max_age_hours: 1, severity: 'info' },
    ]);
    assert.equal(watches.length, 1);
    assert.equal(watches[0].severity, 'critical');
    assert.equal(watches[0].branch, 'main');
    assert.equal(watches[0].maxAgeMs, 2 * HOUR);
    assert.equal(errors.length, 4);
    assert.deepEqual(validateWatches(undefined), { watches: [], errors: [] });
    assert.equal(validateWatches({}).errors.length, 1);
  });

  it('committed config watches the munin TLS posture workflow', () => {
    const repoConfig = path.join(__dirname, '..', 'heimdall.config.json');
    const { watches, errors } = loadWorkflowWatches(repoConfig, repoConfig);
    assert.deepEqual(errors, []);
    assert.deepEqual(watches.map((w) => `${w.repo}/${w.workflow}`), ['Magnus-Gille/munin-memory/tls-posture.yml']);
  });

  it('an overlay inherits the committed list unless it supplies workflow_watches', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-wf-'));
    const committed = path.join(dir, 'committed.json');
    const overlay = path.join(dir, 'overlay.json');
    fs.writeFileSync(committed, JSON.stringify({ workflow_watches: [{ repo: 'a/b', workflow: 'x.yml', label: 'X', max_age_hours: 1 }] }));
    fs.writeFileSync(overlay, JSON.stringify({ services: [] }));
    assert.equal(loadWorkflowWatches(overlay, committed).watches.length, 1);
    fs.writeFileSync(overlay, JSON.stringify({ workflow_watches: [] }));
    assert.equal(loadWorkflowWatches(overlay, committed).watches.length, 0);
    assert.equal(loadWorkflowWatches(path.join(dir, 'missing.json'), committed).watches.length, 1);
  });
});

describe('workflow watch polling gate', () => {
  it('polls one 5-minute cycle in six', () => {
    assert.equal(isPollCycle(NOW), true);
    assert.equal(isPollCycle(NOW + 5 * 60_000), false);
    assert.equal(isPollCycle(NOW + 30 * 60_000), true);
  });

  it('does not call GitHub off-cycle', async () => {
    const db = openDatabase(':memory:');
    const fetch = fakeFetch([]);
    const out = await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW + 5 * 60_000, fetch });
    assert.equal(out.polled, false);
    assert.equal(fetch.calls.length, 0);
    db.close();
  });
});

describe('workflow watch alerts', () => {
  let db;
  beforeEach(() => { db = openDatabase(':memory:'); });
  afterEach(() => { db.close(); });

  it('a failed newest run raises one critical alert with the run URL, sent unauthenticated', async () => {
    const fetch = fakeFetch([run(2, 'failure', NOW - HOUR), run(1, 'success', NOW - 25 * HOUR)]);
    const out = await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch });
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW + 30 * 60_000, fetch });
    assert.deepEqual(out.failing, ['Munin TLS posture']);
    const alerts = active(db);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].title, failTitle(WATCH));
    assert.equal(alerts[0].severity, 'critical');
    assert.match(alerts[0].detail, /actions\/runs\/2/);
    assert.equal(getPendingCriticalAlertNotifications(db, iso(NOW + HOUR)).length, 1);
    const { url, init } = fetch.calls[0];
    assert.match(url, /^https:\/\/api\.github\.com\/repos\/Magnus-Gille\/munin-memory\/actions\/workflows\/tls-posture\.yml\/runs\?branch=main/);
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.redirect, 'error');
  });

  it('a later success resolves it', async () => {
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch([run(2, 'failure', NOW - HOUR)]) });
    assert.equal(active(db).length, 1);
    const out = await evaluateWorkflowWatches(db, {
      watches: [WATCH], now: NOW + HOUR, fetch: fakeFetch([run(3, 'success', NOW + 0.5 * HOUR), run(2, 'failure', NOW - HOUR)]),
    });
    assert.deepEqual(out.passing, ['Munin TLS posture']);
    assert.equal(active(db).length, 0);
  });

  it('ignores cancelled runs and pull-request runs when picking the verdict', async () => {
    const runs = [
      run(5, 'failure', NOW - 0.1 * HOUR, 'pull_request'),
      run(4, 'cancelled', NOW - 0.2 * HOUR),
      run(3, null, NOW - 0.3 * HOUR, 'schedule', 'in_progress'),
      run(2, 'success', NOW - HOUR, 'workflow_dispatch'),
    ];
    assert.equal(newestVerdict(runs).id, 2);
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch(runs) });
    assert.equal(active(db).length, 0);
  });

  it('warns when no completed run is newer than max age, and clears when one is', async () => {
    const out = await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch([run(1, 'success', NOW - 40 * HOUR)]) });
    assert.deepEqual(out.stale, ['Munin TLS posture']);
    const [alert] = active(db);
    assert.equal(alert.title, staleTitle(WATCH));
    assert.equal(alert.severity, 'warning');
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch([]) });
    assert.match(active(db)[0].detail, /no completed scheduled run/);
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch([run(2, 'success', NOW - HOUR)]) });
    assert.equal(active(db).length, 0);
  });

  it('changes nothing when GitHub is unreachable, errors or returns junk', async () => {
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch([run(2, 'failure', NOW - HOUR)]) });
    for (const fetch of [fakeFetch([], { throws: true }), fakeFetch([], { ok: false }), async () => ({ ok: true, json: async () => ({}) })]) {
      const out = await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch });
      assert.deepEqual(out.unknown, ['Munin TLS posture']);
      assert.equal(active(db).length, 1);
    }
  });

  it('never puts a foreign URL into the alert detail', async () => {
    const r = run(9, 'failure', NOW - HOUR);
    r.html_url = 'https://evil.example/actions/runs/9';
    await evaluateWorkflowWatches(db, { watches: [WATCH], now: NOW, fetch: fakeFetch([r]) });
    assert.doesNotMatch(active(db)[0].detail, /evil/);
    assert.match(active(db)[0].detail, /https:\/\/github\.com\/Magnus-Gille\/munin-memory\/actions$/);
  });
});
