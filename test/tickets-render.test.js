'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildSnapshot, weekStart } = require('../src/plane');
const { ticketsPage } = require('../src/render/tickets');

const DAY = 86400000;
const NOW = Date.parse('2026-11-18T12:00:00Z');
const thisWeek = weekStart(NOW);

function makeWeekly(overrides = {}) {
  return Array.from({ length: 12 }, (_, i) => ({
    weekStart: thisWeek - (11 - i) * 7 * DAY,
    opened: overrides[i]?.opened ?? 0,
    closed: overrides[i]?.closed ?? 0,
  }));
}

function makeSnapshot(over = {}) {
  return {
    totals: {
      total: 100,
      open: 25,
      closed7d: 14,
      closed30d: 40,
      opened7d: 6,
      opened30d: 28,
      inCycle: 8,
      groups: { completed: 70, started: 10, unstarted: 8, backlog: 7, cancelled: 5, other: 0 },
    },
    projects: [
      {
        identifier: 'HEIM',
        name: 'Heimdall',
        groups: { completed: 70, started: 10, unstarted: 8, backlog: 7, cancelled: 5, other: 0 },
        total: 100,
        open: 25,
        pct: 70,
        truncated: false,
      },
    ],
    cycles: [
      { project: 'HEIM', name: 'Sprint 4', start: NOW - 3 * DAY, end: NOW + 11 * DAY, total: 10, completed: 2, cancelled: 0, pct: 20, elapsedPct: 21, daysLeft: 12 },
    ],
    modules: [
      { project: 'HEIM', name: 'Top Charts', status: 'in-progress', start: NOW - 5 * DAY, target: NOW + 10 * DAY, total: 5, completed: 2, pct: 40 },
    ],
    weekly: makeWeekly({ 9: { opened: 5, closed: 7 }, 10: { opened: 4, closed: 9 }, 11: { opened: 6, closed: 14 } }),
    ...over,
  };
}

describe('ticketsPage top charts & layout', () => {
  it('places Status breakdown and Opened vs Closed charts side-by-side right below Overview and removes bottom throughput card', () => {
    const html = ticketsPage('test-v1', { configured: true, snapshot: makeSnapshot() });

    const idxOverview = html.indexOf('Overview');
    const idxDonut = html.indexOf('Status breakdown');
    const idxWeekly = html.indexOf('Opened vs Closed (weekly)');
    const idxCycles = html.indexOf('Current cycles');
    const idxModules = html.indexOf('Open modules / roadmap');
    const idxProjects = html.indexOf('Progress per project');

    assert.ok(idxOverview > 0);
    assert.ok(idxOverview < idxDonut, 'Status breakdown must follow Overview');
    assert.ok(idxDonut < idxWeekly, 'Opened vs Closed must sit beside Status breakdown');
    assert.ok(idxWeekly < idxCycles, 'Top charts must appear before Current cycles');
    assert.ok(idxCycles < idxModules, 'Current cycles before Open modules');
    assert.ok(idxModules < idxProjects, 'Open modules before Progress per project');
    assert.doesNotMatch(html, /Throughput — closed per week/);
    assert.match(html, /<div class="tk-top-charts col-full">/);
  });

  it('renders Net 7d badge in green when shrinking/flat, amber when growing, and stale when unavailable', () => {
    const shrinking = ticketsPage('v', { configured: true, snapshot: makeSnapshot() });
    assert.match(shrinking, /tk-net-badge is-ok[\s\S]*?−8 net \(7d\)/);

    const flatSnap = makeSnapshot({ totals: { ...makeSnapshot().totals, opened7d: 10, closed7d: 10 } });
    const flat = ticketsPage('v', { configured: true, snapshot: flatSnap });
    assert.match(flat, /tk-net-badge is-ok[\s\S]*?0 net \(7d\)/);

    const growingSnap = makeSnapshot({ totals: { ...makeSnapshot().totals, opened7d: 19, closed7d: 4 } });
    const growing = ticketsPage('v', { configured: true, snapshot: growingSnap });
    assert.match(growing, /tk-net-badge is-warn[\s\S]*?\+15 net \(7d\)/);

    const legacyTotals = { ...makeSnapshot().totals };
    delete legacyTotals.opened7d;
    const legacy = ticketsPage('v', { configured: true, snapshot: makeSnapshot({ totals: legacyTotals }) });
    assert.match(legacy, /tk-net-badge is-stale[\s\S]*?net n\/a \(7d\)/);
  });

  it('renders the retro SVG donut chart with exact proportions, center readout, and legend table', () => {
    const snap = makeSnapshot({
      totals: {
        total: 1000,
        open: 155,
        closed7d: 20,
        closed30d: 80,
        opened7d: 10,
        opened30d: 50,
        inCycle: 12,
        groups: { completed: 840, started: 50, unstarted: 40, backlog: 62, cancelled: 5, other: 3 },
      },
    });
    const html = ticketsPage('v', { configured: true, snapshot: snap });

    assert.match(html, /<svg class="tk-donut" viewBox="0 0 180 180"/);
    assert.match(html, /stroke-dasharray="[\d.]+ [\d.]+"/);
    assert.match(html, /stroke-dashoffset="-[\d.]+"/);
    assert.match(html, /class="tk-donut-pct"[^>]*>84%</);
    assert.match(html, /155 open/);
    assert.match(html, /1000 total/);

    assert.match(html, /Done[\s\S]*?840[\s\S]*?84%/);
    assert.match(html, /In progress[\s\S]*?50[\s\S]*?5%/);
    assert.match(html, /Todo[\s\S]*?40[\s\S]*?4%/);
    assert.match(html, /Backlog[\s\S]*?62[\s\S]*?6%/);
    assert.match(html, /Cancelled[\s\S]*?5[\s\S]*?&lt;1%/);
    assert.match(html, /Other[\s\S]*?3[\s\S]*?&lt;1%/);
  });

  it('renders the Opened vs Closed weekly grouped SVG bar chart with tooltips, axes, and 7d summary', () => {
    const html = ticketsPage('v', { configured: true, snapshot: makeSnapshot() });

    assert.match(html, /<svg class="tk-weekly" viewBox="0 0 600 200"/);
    assert.match(html, /class="tk-wbar-opened"/);
    assert.match(html, /class="tk-wbar-closed"/);
    assert.match(html, /class="tk-gridline"/);
    assert.match(html, /Week of 2026-11-16: 6 opened/);
    assert.match(html, /Week of 2026-11-16: 14 closed/);
    assert.match(html, /11-16/);
    assert.match(html, /7d: <strong>6<\/strong> opened · <strong>14<\/strong> closed/);
    assert.doesNotMatch(html, /No opened timestamps recorded/);
  });

  it('handles zero-ticket, missing opened, and legacy snapshot edge cases cleanly without NaN', () => {
    const zeroSnap = buildSnapshot([], NOW);
    const zeroHtml = ticketsPage('v', { configured: true, snapshot: zeroSnap });
    assert.match(zeroHtml, /class="tk-donut-pct"[^>]*>0%</);
    assert.match(zeroHtml, /0 open/);
    assert.match(zeroHtml, /0 total/);
    assert.match(zeroHtml, /No opened timestamps recorded/);
    assert.doesNotMatch(zeroHtml, /NaN/);

    const noGroupsSnap = makeSnapshot();
    delete noGroupsSnap.totals.groups;
    noGroupsSnap.weekly = makeWeekly({ 11: { opened: 0, closed: 5 } });
    const legacyHtml = ticketsPage('v', { configured: true, snapshot: noGroupsSnap });
    assert.match(legacyHtml, /class="tk-donut-pct"[^>]*>70%</);
    assert.match(legacyHtml, /No opened timestamps recorded/);
    assert.doesNotMatch(legacyHtml, /NaN/);
  });

  it('escapes HTML in project, cycle, module, and error names', () => {
    const snap = makeSnapshot({
      projects: [{
        identifier: '<img src=x onerror=alert(1)>',
        name: '<b>bad</b>',
        groups: { completed: 1, started: 0, unstarted: 0, backlog: 0, cancelled: 0, other: 0 },
        total: 1,
        open: 0,
        pct: 100,
      }],
      cycles: [{ project: 'HEIM', name: '<script>cycle</script>', start: NOW - DAY, end: NOW + DAY, total: 2, completed: 1, cancelled: 0, pct: 50, elapsedPct: 50, daysLeft: 2 }],
      modules: [{ project: 'HEIM', name: '<svg onload=alert(2)>', status: '<b>open</b>', start: null, target: null, total: null, completed: null, pct: null }],
    });
    const html = ticketsPage('v', { configured: true, snapshot: snap, errors: [{ project: '<script>err</script>' }] });
    assert.doesNotMatch(html, /<script>cycle<\/script>/);
    assert.doesNotMatch(html, /<script>err<\/script>/);
    assert.doesNotMatch(html, /<img src=x/);
    assert.doesNotMatch(html, /<svg onload=/);
    assert.match(html, /&lt;script&gt;cycle&lt;\/script&gt;/);
    assert.match(html, /&lt;script&gt;err&lt;\/script&gt;/);
  });

  it('renders Nostromo CRT instrument bezel, oscilloscope graticule, LED masks, and console prompts', () => {
    const html = ticketsPage('test-v2', { configured: true, snapshot: makeSnapshot() });

    // Self-hosted console font stylesheet (Michroma + IBM Plex Mono)
    assert.match(html, /href="\/css\/fonts\.css\?v=test-v2"/);

    // 60 graduated bezel ticks (4 cardinal, 8 major, 48 minor)
    const cardinalTicks = (html.match(/class="tk-tick is-cardinal"/g) || []).length;
    const majorTicks = (html.match(/class="tk-tick is-major"/g) || []).length;
    const minorTicks = (html.match(/class="tk-tick is-minor"/g) || []).length;
    assert.equal(cardinalTicks, 4);
    assert.equal(majorTicks, 8);
    assert.equal(minorTicks, 48);

    // CRT glass, reticle, scanline overlay, segmented LED arc mask, dotted telemetry leader
    assert.match(html, /id="tk-crt-glass"/);
    assert.match(html, /id="tk-donut-scan"/);
    assert.match(html, /id="tk-donut-segmask"/);
    assert.match(html, /class="tk-donut-reticle"/);
    assert.match(html, /class="tk-leader"/);

    // CRT oscilloscope screen, vertical + horizontal graticule, LED bar mask, peak caps
    assert.match(html, /class="tk-scope-frame"/);
    assert.match(html, /SYS\.FLOW \/\/ 12W ISO/);
    assert.match(html, /id="tk-led-mask-pat"/);
    assert.match(html, /id="tk-led-mask"/);
    assert.match(html, /class="tk-gridline-v"/);
    assert.match(html, /class="tk-cal-tick"/);
    assert.match(html, /class="tk-wcap-opened"/);
    assert.match(html, /class="tk-wcap-closed"/);

    // Terminal command prompts and KPI phosphor states
    assert.match(html, /heimdall&gt;<\/span> tickets --overview/);
    assert.match(html, /heimdall&gt;<\/span> tickets --breakdown/);
    assert.match(html, /heimdall&gt;<\/span> tickets --velocity 12w/);
    assert.match(html, /heimdall&gt;<\/span> tickets --cycles --active/);
    assert.match(html, /heimdall&gt;<\/span> tickets --modules --open/);
    assert.match(html, /heimdall&gt;<\/span> tickets --projects --all/);
    assert.match(html, /class="kpi-val is-warn">25</);
    assert.match(html, /class="kpi-val is-ok">14</);

    // Zero inline scripts (CSP-safe)
    assert.doesNotMatch(html, /<script(?![^>]*src=)/i);
  });
});
