'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildSnapshot, buildSprintMarkers, createPlaneClient, listAll, weekStart, MAX_SPRINT_MARKERS } = require('../src/plane');
const { ticketsPage } = require('../src/render/tickets');

const NOW = Date.parse('2026-11-18T12:00:00Z');
const iso = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString();

const STATES = [
  { id: 's-b', group: 'backlog' }, { id: 's-t', group: 'unstarted' }, { id: 's-s', group: 'started' },
  { id: 's-d', group: 'completed' }, { id: 's-c', group: 'cancelled' }, { id: 's-x', group: 'triage' },
];

function rawProject(over = {}) {
  return {
    identifier: 'HUGIN', name: 'hugin', states: STATES, truncated: false,
    issues: [
      { state: 's-b' }, { state: 's-t' }, { state: 's-s' }, { state: 's-x' },
      { state: 's-d', completed_at: iso(2) }, { state: 's-d', completed_at: iso(20) },
      { state: 's-d', completed_at: iso(200) }, { state: 's-c' },
      { state: 's-d', completed_at: iso(1), archived_at: iso(0) },
    ],
    cycles: [
      { name: 'Etapp 1', start_date: '2026-11-17', end_date: '2026-11-30', total_issues: 8, completed_issues: 2, cancelled_issues: 1 },
      { name: 'Old', start_date: '2026-10-01', end_date: '2026-10-14', total_issues: 5, completed_issues: 5 },
      { name: 'Draft', start_date: null, end_date: null },
    ],
    modules: [
      { name: 'M1', status: 'in-progress', target_date: '2026-12-01', total_issues: 4, completed_issues: 1 },
      { name: 'M2', status: 'completed', total_issues: 2, completed_issues: 2 },
      { name: 'M3', status: 'planned' },
    ],
    ...over,
  };
}

describe('buildSnapshot', () => {
  const snap = buildSnapshot([rawProject()], NOW);

  it('groups by state group, unknown groups into other, skips archived', () => {
    const p = snap.projects[0];
    assert.deepEqual(p.groups, { backlog: 1, unstarted: 1, started: 1, completed: 3, cancelled: 1, other: 1 });
    assert.equal(p.total, 8);
    assert.equal(p.open, 4);
    assert.equal(p.pct, 38);
  });

  it('computes totals and weekly throughput', () => {
    assert.equal(snap.totals.open, 4);
    assert.equal(snap.totals.closed7d, 1);
    assert.equal(snap.totals.closed30d, 2);
    assert.equal(snap.totals.opened7d, 0);
    assert.equal(snap.totals.opened30d, 0);
    assert.deepEqual(snap.totals.groups, { backlog: 1, unstarted: 1, started: 1, completed: 3, cancelled: 1, other: 1 });
    assert.equal(snap.weekly.length, 12);
    assert.equal(snap.weekly.reduce((a, w) => a + w.closed, 0), 2); // 200 days ago falls outside
    assert.equal(snap.weekly.reduce((a, w) => a + w.opened, 0), 0);
    assert.equal(snap.weekly.at(-1).weekStart, weekStart(NOW));
  });

  it('aggregates totals.groups, opened7d, opened30d, and weekly opened across projects', () => {
    const multi = buildSnapshot([
      rawProject({
        identifier: 'A',
        issues: [
          { state: 's-b', created_at: iso(1) },
          { state: 's-t', created_at: iso(5) },
          { state: 's-s', created_at: iso(14) },
          { state: 's-d', created_at: iso(10), completed_at: iso(2) },
          { state: 's-c', created_at: iso(40) },
          { state: 's-x', created_at: iso(200) },
          { state: 's-b', created_at: 'not-a-date' },
          { state: 's-b', created_at: iso(1), archived_at: iso(0) },
        ],
      }),
      rawProject({
        identifier: 'B',
        issues: [
          { state: 's-s', created_at: iso(3) },
          { state: 's-d', created_at: iso(25), completed_at: iso(4) },
        ],
      }),
    ], NOW);

    assert.deepEqual(multi.totals.groups, {
      backlog: 2,
      unstarted: 1,
      started: 2,
      completed: 2,
      cancelled: 1,
      other: 1,
    });
    assert.equal(multi.totals.total, 9);
    assert.equal(multi.totals.open, 6);
    assert.equal(multi.totals.opened7d, 3);  // A: 1d, 5d; B: 3d (archived skipped)
    assert.equal(multi.totals.opened30d, 6); // + A: 10d, 14d; B: 25d
    assert.equal(multi.totals.closed7d, 2);
    assert.equal(multi.totals.closed30d, 2);
    assert.equal(multi.weekly.reduce((a, w) => a + w.opened, 0), 7); // + A: 40d; 200d outside 12w
    assert.equal(multi.weekly.reduce((a, w) => a + w.closed, 0), 2);
    assert.equal(multi.weekly.at(-1).opened, 1); // 1d ago (Tue, current week starting 2026-11-16)
    assert.equal(multi.weekly.at(-2).opened, 2); // 3d ago (Sun) and 5d ago (Fri, week starting 2026-11-09)
  });

  it('only includes current dated cycles, using cycle counts', () => {
    assert.equal(snap.cycles.length, 1);
    const c = snap.cycles[0];
    assert.equal(c.name, 'Etapp 1');
    assert.equal(c.pct, 25);
    assert.ok(c.daysLeft > 0 && c.elapsedPct > 0);
    assert.equal(snap.totals.inCycle, 5);
  });

  it('lists only open modules and tolerates missing counts', () => {
    assert.deepEqual(snap.modules.map((m) => m.name), ['M1', 'M3']);
    assert.equal(snap.modules[0].pct, 25);
    assert.equal(snap.modules[1].pct, null);
  });
});

describe('listAll', () => {
  it('follows cursors and flags the page ceiling', async () => {
    const pages = [
      { results: [1], next_page_results: true, next_cursor: 'a' },
      { results: [2], next_page_results: true, next_cursor: 'b' },
      { results: [3], next_page_results: false },
    ];
    let i = 0;
    const cfg = { baseUrl: 'http://x', apiKey: 'k', workspace: 'w' };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => pages[i++] });
    assert.deepEqual(await listAll(cfg, 'p', fetchImpl), { items: [1, 2, 3], truncated: false });
    i = 0;
    assert.deepEqual(await listAll(cfg, 'p', fetchImpl, 2), { items: [1, 2], truncated: true });
  });
});

function fakePlane(fail = false) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, key: opts.headers['X-API-Key'] });
    if (fail) throw new Error('ECONNREFUSED');
    const u = new URL(url);
    const body = u.pathname.endsWith('/projects/') ? { results: [{ id: 'p1', identifier: 'HUGIN', name: 'hugin' }, { id: 'p2', identifier: 'SAGA', name: 'saga' }] }
      : u.pathname.endsWith('/states/') ? { results: STATES }
      : u.pathname.endsWith('/issues/') ? { results: [{ state: 's-d', completed_at: new Date().toISOString() }, { state: 's-s' }] }
      : { results: [] };
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, calls };
}

describe('createPlaneClient', () => {
  const env = { PLANE_BASE_URL: 'http://plane.test/', PLANE_API_KEY: 'secret', PLANE_PROJECTS: 'HUGIN' };

  it('is disabled without config', async () => {
    const c = createPlaneClient({ env: {}, fetchImpl: fakePlane().fetchImpl });
    assert.equal((await c.get()).configured, false);
  });

  it('fetches only wanted projects, caches, and sends the key as a header', async () => {
    const { fetchImpl, calls } = fakePlane();
    const c = createPlaneClient({ env, fetchImpl });
    const r = await c.get();
    assert.equal(r.snapshot.projects.length, 1);
    assert.equal(r.snapshot.totals.closed7d, 1);
    assert.ok(calls.every((x) => x.key === 'secret' && !x.url.includes('secret')));
    const n = calls.length;
    await c.get();
    assert.equal(calls.length, n); // warm cache: no refetch
  });

  it('reports unreachable without throwing', async () => {
    const r = await createPlaneClient({ env, fetchImpl: fakePlane(true).fetchImpl }).get();
    assert.equal(r.snapshot, null);
    assert.equal(r.error, 'Plane unreachable');
  });

  it('pre-warms the cache when started and cleans up on stop', async () => {
    const { fetchImpl, calls } = fakePlane();
    const c = createPlaneClient({ env, fetchImpl, ttlMs: 60000 });
    const timer = c.start(60000);
    assert.ok(timer);
    try {
      const r = await c.get();
      assert.equal(r.snapshot.projects.length, 1);
      const countAfterWarm = calls.length;
      assert.ok(countAfterWarm > 0);
      await c.get();
      assert.equal(calls.length, countAfterWarm);
    } finally {
      c.stop();
    }
  });
});

describe('ticketsPage', () => {
  it('renders not-configured and unreachable states', () => {
    assert.match(ticketsPage('t', { configured: false }), /not configured/);
    assert.match(ticketsPage('t', { configured: true, snapshot: null, error: 'boom' }), /unreachable/);
  });

  it('renders the snapshot and escapes names', () => {
    const snap = buildSnapshot([rawProject({ name: '<b>x</b>', cycles: [{ name: '<script>', start_date: '2026-11-17', end_date: '2026-11-30', total_issues: 1 }] })], Date.now());
    const html = ticketsPage('t', { configured: true, snapshot: snap, errors: [{ project: 'MUNIN' }], fetchedAt: Date.now() - 600000, stale: true });
    assert.match(html, /Progress per project/);
    assert.match(html, /<svg class="tk-weekly"/);
    assert.match(html, /cached data/);
    assert.match(html, /MUNIN/);
    assert.doesNotMatch(html, /<script>/);
  });
});

describe('resilience', () => {
  const env = { PLANE_BASE_URL: 'http://plane.test', PLANE_API_KEY: 'secret', PLANE_PROJECTS: 'HUGIN' };
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  const route = (u, issues = [{ state: 's-s' }]) => {
    const p = new URL(u).pathname;
    return ok(p.endsWith('/projects/') ? { results: [{ id: 'p1', identifier: 'HUGIN', name: 'h' }] }
      : p.endsWith('/states/') ? { results: STATES } : p.endsWith('/issues/') ? { results: issues } : { results: [] });
  };

  it('honours Retry-After on 429 and then succeeds', async () => {
    const waits = [];
    let first = true;
    const fetchImpl = async (u) => {
      if (first) { first = false; return { ok: false, status: 429, headers: { get: () => '7' } }; }
      return route(u);
    };
    const r = await createPlaneClient({ env, fetchImpl, sleepImpl: async (ms) => waits.push(ms) }).get();
    assert.deepEqual(waits, [7000]);
    assert.equal(r.snapshot.totals.total, 1);
  });

  it('gives up after repeated 429s with a fixed error code', async () => {
    const fetchImpl = async () => ({ ok: false, status: 429, headers: { get: () => null } });
    const r = await createPlaneClient({ env, fetchImpl, sleepImpl: async () => {} }).get();
    assert.equal(r.snapshot, null);
    assert.equal(r.error, 'Plane rate limited');
  });

  it('keeps last good data when the refresh fails outright', async () => {
    let t = 1000, broken = false;
    const fetchImpl = async (u) => {
      if (broken) return { ok: false, status: 500 };
      return route(u);
    };
    const c = createPlaneClient({ env, fetchImpl, now: () => t, ttlMs: 10 });
    assert.equal((await c.get()).snapshot.totals.total, 1);
    broken = true; t += 100;
    await c.get(); await c.refresh();
    const r = await c.get();
    assert.equal(r.snapshot.totals.total, 1);
    assert.equal(r.stale, true);
    assert.match(r.error, /HTTP 500/);
  });

  it('carries a failing project forward and flags it', async () => {
    let t = 1000, failIssues = false;
    const fetchImpl = async (u) => (failIssues && new URL(u).pathname.endsWith('/issues/') ? { ok: false, status: 500 } : route(u));
    const c = createPlaneClient({ env, fetchImpl, now: () => t, ttlMs: 10 });
    await c.get();
    failIssues = true; t += 100;
    await c.refresh();
    const r = await c.get();
    assert.equal(r.snapshot.totals.total, 1);
    assert.deepEqual(r.errors.map((e) => e.project), ['HUGIN']);
  });

  it('does not relay upstream body fragments and backs off after a cold failure', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <, "<!DOCTYPE"'); } }; };
    const c = createPlaneClient({ env, fetchImpl });
    const r = await c.get();
    assert.equal(r.error, 'Plane bad response');
    const n = calls;
    await c.get();
    assert.equal(calls, n); // inside back-off window: no refetch
  });

  it('refuses redirects so the key is never forwarded', async () => {
    let init;
    await createPlaneClient({ env, fetchImpl: async (u, o) => { init = o; return route(u); } }).get();
    assert.equal(init.redirect, 'error');
  });

  it('buckets weeks correctly across Sunday/Monday and year rollover', () => {
    assert.equal(new Date(weekStart(Date.parse('2026-11-22T23:59:59Z'))).toISOString(), '2026-11-16T00:00:00.000Z'); // Sunday
    assert.equal(new Date(weekStart(Date.parse('2026-11-23T00:00:00Z'))).toISOString(), '2026-11-23T00:00:00.000Z'); // Monday
    assert.equal(new Date(weekStart(Date.parse('2027-01-01T12:00:00Z'))).toISOString(), '2026-12-28T00:00:00.000Z');
  });
});

describe('sprint markers', () => {
  it('filters invalid/archived cycles, sorts chronologically, sanitizes labels, and caps count', () => {
    const project = {
      identifier: 'HEIM',
      name: 'Heimdall',
      cycles: [
        { name: 'Sprint\n\t2\x00', start_date: '2026-11-10', end_date: '2026-11-24' },
        { name: 'Sprint 1', start_date: '2026-10-20', end_date: '2026-11-03' },
        { name: 'Archived', start_date: '2026-11-01', end_date: '2026-11-05', archived_at: '2026-11-06T00:00:00Z' },
        { name: 'Undated', start_date: null, end_date: '2026-11-10' },
        { name: 'Inverted', start_date: '2026-11-20', end_date: '2026-11-10' },
        { name: 'X'.repeat(120), start_date: '2026-11-25', end_date: '2026-12-09' },
      ],
    };
    const markers = buildSprintMarkers(project, { now: NOW });
    assert.equal(markers.length, 3);
    assert.deepEqual(markers.map((m) => m.label), ['Sprint 1', 'Sprint 2', 'X'.repeat(80)]);
    assert.equal(markers[0].active, false);
    assert.equal(markers[1].active, true);
    assert.equal(markers[1].source, 'plane-cycle');
    assert.equal(markers[1].project, 'HEIM');
    assert.equal(markers[1].start, '2026-11-10T00:00:00.000Z');
    assert.equal(markers[1].end, '2026-11-24T00:00:00.000Z');

    const windowed = buildSprintMarkers(project, { since: '2026-11-15T00:00:00Z', asOf: '2026-11-20T00:00:00Z', now: NOW });
    assert.deepEqual(windowed.map((m) => m.label), ['Sprint 2']);

    const many = {
      identifier: 'HEIM',
      cycles: Array.from({ length: 30 }, (_, i) => {
        const d = new Date(Date.UTC(2026, 0, 1 + i * 7)).toISOString().slice(0, 10);
        const e = new Date(Date.UTC(2026, 0, 5 + i * 7)).toISOString().slice(0, 10);
        return { name: `C${i + 1}`, start_date: d, end_date: e };
      }),
    };
    const capped = buildSprintMarkers(many, { now: NOW });
    assert.equal(capped.length, MAX_SPRINT_MARKERS);
    assert.equal(capped[0].label, 'C7');
    assert.equal(capped.at(-1).label, 'C30');
  });

  it('maps repo slugs to Plane projects and degrades gracefully when unconfigured or cycles fail', async () => {
    const unconfigured = createPlaneClient({ env: {}, fetchImpl: async () => { throw new Error('should not fetch'); } });
    assert.deepEqual(unconfigured.getSprintMarkersForRepo('heimdall'), []);

    const env = {
      PLANE_BASE_URL: 'http://plane.test',
      PLANE_API_KEY: 'secret',
      PLANE_PROJECTS: 'HEIM,INFER,MUNIN,TOKEN,GRIM,BROKKR,SAGA',
    };
    let cycleStatus = 200;
    const projects = [
      { id: 'p-heim', identifier: 'HEIM', name: 'heimdall' },
      { id: 'p-infer', identifier: 'INFER', name: 'Gille Inference' },
      { id: 'p-munin', identifier: 'MUNIN', name: 'munin-memory' },
      { id: 'p-token', identifier: 'TOKEN', name: 'tokenatlas' },
      { id: 'p-grim', identifier: 'GRIM', name: 'grimnir' },
      { id: 'p-brokkr', identifier: 'BROKKR', name: 'brokkr' },
      { id: 'p-saga', identifier: 'SAGA', name: 'SagaScript' },
    ];
    const fetchImpl = async (url) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/projects/')) return { ok: true, status: 200, json: async () => ({ results: projects }) };
      if (p.endsWith('/states/')) return { ok: true, status: 200, json: async () => ({ results: STATES }) };
      if (p.endsWith('/issues/')) return { ok: true, status: 200, json: async () => ({ results: [{ state: 's-s' }] }) };
      if (p.endsWith('/cycles/')) {
        if (cycleStatus !== 200) return { ok: false, status: cycleStatus };
        const proj = projects.find((x) => p.includes(`/${x.id}/`));
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: [{ name: `${proj.identifier} Sprint 1`, start_date: '2026-11-10', end_date: '2026-11-24' }] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ results: [] }) };
    };

    const client = createPlaneClient({ env, fetchImpl, now: () => NOW });
    // Cold cache returns [] immediately without blocking
    assert.deepEqual(client.getSprintMarkersForRepo('heimdall'), []);
    await client.refresh();

    for (const [slug, id] of [
      ['heimdall', 'HEIM'],
      ['gille-inference', 'INFER'],
      ['munin-memory', 'MUNIN'],
      ['tokenatlas', 'TOKEN'],
      ['grimnir', 'GRIM'],
      ['brokkr', 'BROKKR'],
      ['sagascript', 'SAGA'],
    ]) {
      const m = client.getSprintMarkersForRepo(slug);
      assert.equal(m.length, 1, slug);
      assert.equal(m[0].label, `${id} Sprint 1`);
      assert.equal(m[0].active, true);
    }
    assert.deepEqual(client.getSprintMarkersForRepo('unknown-repo'), []);

    // Non-2xx on /cycles/ during cold refresh must not break project/issue fetching
    cycleStatus = 404;
    const partialClient = createPlaneClient({ env: { ...env, PLANE_PROJECTS: 'HEIM' }, fetchImpl, now: () => NOW });
    const res = await partialClient.get();
    assert.equal(res.snapshot.projects.length, 1);
    assert.equal(res.snapshot.totals.total, 1);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(partialClient.getSprintMarkersForRepo('heimdall'), []);
  });
});
