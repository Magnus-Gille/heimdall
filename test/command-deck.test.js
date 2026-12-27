'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { parseTimeWindow, buildAvailabilitySegments, getHardwareTelemetry } = require('../src/hardware-telemetry');
const { buildSnapshot } = require('../src/plane');
const { buildProjectCards, summarizeCodeHealth } = require('../src/project-cards');
const { openDatabase, recordFleetPush } = require('../src/db');
const { buildApp } = require('../src/server');

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cmd-'));
  return openDatabase(path.join(dir, 'test.db'));
}

describe('hardware-telemetry: parseTimeWindow', () => {
  it('resolves preset ranges accurately', () => {
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    const w6 = parseTimeWindow({ range: '6h', now });
    assert.equal(w6.range, '6h');
    assert.equal(w6.toMs - w6.fromMs, 6 * 3600 * 1000);
    assert.equal(w6.zoomed, false);

    const w30 = parseTimeWindow({ range: '30d', now });
    assert.equal(w30.range, '30d');
    assert.equal(w30.toMs - w30.fromMs, 30 * 24 * 3600 * 1000);
  });

  it('resolves custom zoom window and enforces min 5m span', () => {
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    const w = parseTimeWindow({ from: now - 3600 * 1000, to: now - 1800 * 1000, now });
    assert.equal(w.range, 'custom');
    assert.equal(w.zoomed, true);
    assert.equal(w.toMs - w.fromMs, 1800 * 1000);

    const tiny = parseTimeWindow({ from: now - 10000, to: now, now });
    assert.equal(tiny.toMs - tiny.fromMs, 5 * 60 * 1000);
  });
});

describe('hardware-telemetry: buildAvailabilitySegments', () => {
  it('reports 100% online when samples arrive regularly', () => {
    const from = Date.UTC(2026, 11, 27, 10, 0, 0);
    const to = from + 3600 * 1000;
    const stamps = [];
    for (let t = from; t <= to; t += 60 * 1000) stamps.push(t);

    const av = buildAvailabilitySegments(stamps, from, to, { alwaysOn: true });
    assert.equal(av.uptimePct, 100);
    assert.equal(av.outageCount, 0);
    assert.equal(av.segments.length, 1);
    assert.equal(av.segments[0].state, 'online');
  });

  it('detects an offline outage gap on an always-on host', () => {
    const from = Date.UTC(2026, 11, 27, 10, 0, 0);
    const to = from + 2 * 3600 * 1000;
    const stamps = [
      from, from + 60000, from + 120000,
      // 45-minute outage gap
      from + 48 * 60000, from + 49 * 60000, to,
    ];
    const av = buildAvailabilitySegments(stamps, from, to, { alwaysOn: true });
    assert.equal(av.outageCount, 2); // gap + trailing gap after 49m -> 120m
    assert.ok(av.uptimePct < 100);
    assert.ok(av.segments.some((s) => s.state === 'offline'));
  });

  it('classifies long gaps on non-always-on hosts as sleeping, not offline', () => {
    const from = Date.UTC(2026, 11, 27, 10, 0, 0);
    const to = from + 2 * 3600 * 1000;
    const stamps = [from, from + 90 * 60000];
    const av = buildAvailabilitySegments(stamps, from, to, { alwaysOn: false });
    assert.equal(av.outageCount, 0);
    assert.ok(av.segments.some((s) => s.state === 'sleeping'));
    assert.ok(!av.segments.some((s) => s.state === 'offline'));
  });
});

describe('plane per-project runrate & buildProjectCards', () => {
  it('computes per-project closed7d, closed30d, runratePerWeek, and 8-week sparkline', () => {
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    const day = 86400000;
    const snap = buildSnapshot([{
      identifier: 'INFER',
      name: 'Gille Inference',
      states: [
        { id: 's1', group: 'started' },
        { id: 's2', group: 'completed' },
        { id: 's3', group: 'unstarted' },
      ],
      issues: [
        { state: 's1' },
        { state: 's3' },
        { state: 's2', completed_at: new Date(now - 2 * day).toISOString() },
        { state: 's2', completed_at: new Date(now - 5 * day).toISOString() },
        { state: 's2', completed_at: new Date(now - 18 * day).toISOString() },
      ],
      cycles: [],
      modules: [],
    }], now);

    assert.equal(snap.projects.length, 1);
    const p = snap.projects[0];
    assert.equal(p.open, 2);
    assert.equal(p.closed7d, 2);
    assert.equal(p.closed30d, 3);
    assert.equal(p.runratePerWeek, 0.7);
    assert.equal(p.weekly.length, 8);
    assert.equal(p.weekly.reduce((a, w) => a + w.closed, 0), 3);
  });

  it('labels a summed unused-candidates total with its graph status (HEIM-121)', () => {
    const slot = (graph) => ({ metric: 'unused_candidates', latest: { current_status: 'measured', status: 'measured', payload: { candidate_count: 2, graph_status: graph } } });
    const run = (...graphs) => summarizeCodeHealth({ slots: graphs.map(slot) }, { status: 'current' });
    assert.deepEqual([run('qualified').unusedCandidates, run('qualified').unusedGraphStatus], [2, 'qualified']);
    assert.equal(run('unqualified', 'unqualified').unusedGraphStatus, 'unqualified');
    assert.deepEqual([run('qualified', 'unqualified').unusedCandidates, run('qualified', 'unqualified').unusedGraphStatus], [4, 'mixed']);
    assert.equal(run().unusedGraphStatus, null);
  });

  it('joins Plane projects with Code Health summaries (real store slot shape) and includes unlinked measured repos', () => {
    const ch = summarizeCodeHealth({
      slots: [
        { metric: 'coverage', latest: { current_status: 'measured', status: 'measured', payload: { covered: 80, eligible: 100 } } },
        { metric: 'complex_functions', latest: { current_status: 'measured', status: 'measured', payload: { above_threshold_functions: 3, eligible_functions: 50 } } },
        { metric: 'unused_candidates', latest: { current_status: 'measured', status: 'measured', payload: { candidate_count: 4, graph_status: 'unqualified' } } },
        { metric: 'ci_first_attempt', latest: { current_status: 'measured', status: 'measured', payload: { runs: [{ overall_conclusion: 'success' }, { overall_conclusion: 'failure' }] } } },
      ],
    }, { status: 'current', last_success_at: '2026-12-27T10:00:00Z' });

    assert.equal(ch.measured, true);
    assert.equal(ch.coveragePct, 80);
    assert.equal(ch.complexAbove, 3);
    assert.equal(ch.unusedCandidates, 4);
    assert.equal(ch.unusedGraphStatus, 'unqualified');   // HEIM-121: a total never travels without its graph status
    assert.equal(ch.ciFirstAttemptPct, 50);

    const cards = buildProjectCards({
      planeState: {
        configured: true,
        snapshot: {
          totals: { open: 4, closed7d: 2, closed30d: 8, total: 12, inCycle: 1 },
          projects: [
            { identifier: 'INFER', name: 'Gille Inference', open: 4, total: 12, pct: 67, groups: { started: 2, unstarted: 2, backlog: 0, completed: 8 }, closed7d: 2, closed30d: 8, runratePerWeek: 1.9, weekly: [] },
          ],
        },
      },
      codeHealthByRepo: new Map([['gille-inference', ch]]),
      versions: [{ service: 'gille-inference', deployed_commit: 'aaaaaaa', latest_commit: 'bbbbbbb', commits_behind: 2 }],
    });

    const infer = cards.projects.find((p) => p.id === 'INFER');
    assert.ok(infer);
    assert.equal(infer.codeHealth.measured, true);
    assert.equal(infer.codeHealth.coveragePct, 80);
    assert.equal(infer.deploy.state, 'drift');
    assert.equal(infer.deploy.behind, 2);
    // Registered code-health repo sagascript should also be surfaced even if not in Plane
    assert.ok(cards.projects.some((p) => p.repo === 'sagascript'));
  });
});

describe('HTTP routes: /api/telemetry/history, /api/command/projects, and /', () => {
  let db;
  let app;
  const fixedNow = Date.UTC(2026, 11, 27, 12, 0, 0);

  before(async () => {
    db = freshDb();
    for (let i = 6; i >= 0; i--) {
      const ts = new Date(fixedNow - i * 5 * 60 * 1000).toISOString();
      recordFleetPush(db, {
        hostname: 'huginmunin',
        cpu_pct: 20 + i * 3,
        ram_used_pct: 52 + i,
        ram_used_mb: 2100,
        ram_total_mb: 4096,
        temp_cpu_c: 48 + i * 0.8,
        uptime_s: 86400 + i * 300,
      }, ts);
    }
    ({ app } = buildApp(db, { now: () => fixedNow }));
    await app.ready();
  });

  after(async () => {
    await app.close();
    db.close();
  });

  it('serves hardware telemetry series and availability segments', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/telemetry/history?host=huginmunin&range=6h' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.hosts.length, 1);
    assert.equal(body.hosts[0].hostname, 'huginmunin');
    assert.ok(body.hosts[0].series.cpu_pct.length >= 5);
    assert.ok(body.hosts[0].series.temp_cpu_c.length >= 5);
    assert.ok(body.hosts[0].availability.segments.length >= 1);
  });

  it('rejects unknown host names on /api/telemetry/history', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/telemetry/history?host=evil-host' });
    assert.equal(res.statusCode, 400);
  });

  it('serves /api/command/projects with structured payload', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/command/projects' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.projects));
    assert.equal(typeof body.plane.configured, 'boolean');
  });

  it('renders / with the Command Deck hardware console and project grid, CSP-safe', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /id="hw-console"/);
    assert.match(res.body, /id="proj-deck"/);
    assert.match(res.body, /\/css\/console\.css/);
    assert.doesNotMatch(res.body, /chart\.umd/);
    assert.match(res.body, /\/command-deck\.js/);
    assert.doesNotMatch(res.body, /<script(?![^>]*\bsrc=)[^>]*>/i);
  });

  it('has every element id the client looks up, and serves every asset the page names', async () => {
    const body = (await app.inject({ method: 'GET', url: '/' })).body;
    const client = fs.readFileSync(path.join(__dirname, '../public/command-deck.js'), 'utf8');
    const made = new Set([...client.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
    for (const [, id] of client.matchAll(/\$\('([\w-]+)'\)/g)) {
      assert.ok(made.has(id) || body.includes(`id="${id}"`), `missing #${id}`);
    }
    const css = fs.readFileSync(path.join(__dirname, '../public/css/fonts.css'), 'utf8');
    const urls = [...body.matchAll(/(?:href|src)="(\/(?:css\/)?[\w.-]+\.(?:css|js))/g)].map((m) => m[1]).concat([...css.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]));
    assert.ok(urls.length > 6);
    for (const url of new Set(urls)) assert.equal((await app.inject({ method: 'GET', url })).statusCode, 200, url);
  });

  it('getHardwareTelemetry returns availableHosts for multi-host mode', () => {
    const data = getHardwareTelemetry(db, { host: 'all', range: '6h', now: fixedNow });
    assert.ok(data.availableHosts.some((h) => h.hostname === 'huginmunin'));
  });
});
