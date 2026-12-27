'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { renderLlmsTxt, buildAgentBrief, formatAgentBriefMarkdown } = require('../src/agent-surface');
const { openDatabase, recordFleetPush } = require('../src/db');
const { buildApp } = require('../src/server');

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-agent-surface-'));
  return openDatabase(path.join(dir, 'test.db'));
}

describe('agent-surface pure formatters', () => {
  it('renders /llms.txt with single-call entry point and drill-down routes', () => {
    const text = renderLlmsTxt({ version: '63dcb88' });
    assert.match(text, /\/api\/agent\/brief\?format=md/);
    assert.match(text, /\/api\/telemetry\/history/);
    assert.match(text, /\/api\/command\/projects/);
    assert.match(text, /\/api\/code-health/);
    assert.match(text, /gille-inference/);
  });

  it('builds a structured brief and renders compact Markdown', () => {
    const brief = buildAgentBrief({
      version: '63dcb88',
      now: Date.UTC(2026, 11, 27, 13, 0, 0),
      overallStatus: { state: 'healthy', reasons: [] },
      alerts: [{ severity: 'warning', host: 'nas', category: 'disk', title: 'High disk usage' }],
      telemetry: {
        window: { range: '24h', resolution: 'raw', fromIso: '2026-12-26T13:00:00Z', toIso: '2026-12-27T13:00:00Z' },
        hosts: [
          {
            hostname: 'huginmunin', label: 'huginmunin', state: 'online', always_on: true,
            availability: { uptimePct: 100, outageCount: 0 },
            latest: { temp_cpu_c: 51.2, cpu_pct: 20.5, ram_used_pct: 54.0, uptime_s: 90000 },
          },
          { hostname: 'old-node', state: 'retired-unregistered' },
        ],
      },
      projectCards: {
        plane: { configured: true, stale: false, error: null, totals: { open: 10, closed7d: 4, closed30d: 12 } },
        projects: [
          {
            id: 'INFER', name: 'Gille Inference', repo: 'gille-inference',
            tickets: { open: 4, inProgress: 2, pctDone: 70, closed7d: 2, closed30d: 8, runratePerWeek: 1.9, activeCycle: null },
            codeHealth: { registered: true, measured: true, collectionStatus: 'current', coveragePct: 51, ciFirstAttemptPct: 79, complexAbove: 254, unusedCandidates: 7, unusedGraphStatus: 'unqualified' },
            deploy: { state: 'up-to-date', behind: null },
          },
        ],
      },
    });

    assert.equal(brief.schema_version, '1.0');
    assert.equal(brief.hardware.length, 1); // retired host filtered out
    assert.equal(brief.alerts.length, 1);
    assert.equal(brief.projects[0].code_health.coverage_pct, 51);
    assert.equal(brief.projects[0].code_health.unused_candidates, 7);
    assert.equal(brief.projects[0].code_health.unused_candidates_graph_status, 'unqualified');

    const md = formatAgentBriefMarkdown(brief);
    assert.match(md, /# Heimdall Estate Brief/);
    assert.match(md, /\| huginmunin \| online \| 100% \| 0 \| 51\.2°C \| 20\.5% \| 54\.0% \|/);
    assert.match(md, /\| INFER \| gille-inference \| 4 \| 1\.9\/w \| 51% \| 79% \| 254 \| up-to-date \|/);
    assert.match(md, /\[WARNING\] `nas` \(disk\): High disk usage/);
  });
});

describe('HTTP routes: /llms.txt and /api/agent/brief', () => {
  let db;
  let app;
  const fixedNow = Date.UTC(2026, 11, 27, 13, 0, 0);

  before(async () => {
    db = freshDb();
    recordFleetPush(db, {
      hostname: 'huginmunin',
      cpu_pct: 24.5,
      ram_used_pct: 55.2,
      temp_cpu_c: 50.1,
      uptime_s: 86400,
    }, new Date(fixedNow - 30000).toISOString());
    ({ app } = buildApp(db, { now: () => fixedNow }));
    await app.ready();
  });

  after(async () => {
    await app.close();
    db.close();
  });

  it('serves /llms.txt as plain text and links to /docs/repo-onboarding.md', async () => {
    const res = await app.inject({ method: 'GET', url: '/llms.txt' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /^text\/plain/);
    assert.match(res.body, /Heimdall — Agent-First Observability Surface/);
    assert.match(res.body, /\/docs\/repo-onboarding\.md/);
  });

  it('serves /docs/repo-onboarding.md as read-only Markdown', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/repo-onboarding.md' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /^text\/markdown/);
    assert.match(res.body, /# Onboarding a Repository to Heimdall/);
    assert.match(res.body, /scope_version/);
    assert.match(res.body, /\/api\/synthetic-journeys/);
  });

  it('serves /api/agent/brief as JSON by default', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/agent/brief' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.schema_version, '1.0');
    assert.equal(body.service, 'heimdall');
    assert.ok(body.hardware.some((h) => h.hostname === 'huginmunin'));
    assert.ok(Array.isArray(body.projects));
  });

  it('serves /api/agent/brief as Markdown via ?format=md or Accept: text/markdown', async () => {
    const res1 = await app.inject({ method: 'GET', url: '/api/agent/brief?format=md' });
    assert.equal(res1.statusCode, 200);
    assert.match(res1.headers['content-type'], /^text\/markdown/);
    assert.match(res1.body, /# Heimdall Estate Brief/);
    assert.match(res1.body, /huginmunin/);

    const res2 = await app.inject({
      method: 'GET',
      url: '/api/agent/brief',
      headers: { accept: 'text/markdown' },
    });
    assert.equal(res2.statusCode, 200);
    assert.match(res2.headers['content-type'], /^text\/markdown/);
  });
});
