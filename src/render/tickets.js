'use strict';

/**
 * tickets.js — the /tickets page: progress in the Plane ticket system.
 * Server-rendered; charts are inline SVG / CSS bars (no client JS, CSP-safe).
 * Receives only aggregates from src/plane.js, never ticket titles.
 * Project/cycle/module names are free text and always escaped.
 */

const { pageShell } = require('./shell');
const { esc, formatAge } = require('./util');
const { kpi, emptyState } = require('./components');
const { card, grid } = require('./cards');

const SEGMENTS = [
  ['completed', 'Done', 'seg-done'],
  ['started', 'In progress', 'seg-started'],
  ['unstarted', 'Todo', 'seg-unstarted'],
  ['backlog', 'Backlog', 'seg-backlog'],
  ['cancelled', 'Cancelled', 'seg-cancelled'],
  ['other', 'Other', 'seg-other'],
];

const fmtDate = (ms) => (ms == null ? '—' : new Date(ms).toISOString().slice(0, 10));

function fmtShare(count, total) {
  if (!total || !count) return '0%';
  const pct = (count / total) * 100;
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

function resolveGroups(snapshot) {
  if (snapshot?.totals?.groups && typeof snapshot.totals.groups === 'object') {
    const g = snapshot.totals.groups;
    return {
      completed: Number(g.completed) || 0,
      started: Number(g.started) || 0,
      unstarted: Number(g.unstarted) || 0,
      backlog: Number(g.backlog) || 0,
      cancelled: Number(g.cancelled) || 0,
      other: Number(g.other) || 0,
    };
  }
  const out = { backlog: 0, unstarted: 0, started: 0, completed: 0, cancelled: 0, other: 0 };
  for (const p of snapshot?.projects || []) {
    for (const [k] of SEGMENTS) out[k] += Number(p?.groups?.[k]) || 0;
  }
  return out;
}

function netBadge(totals) {
  const closed7d = Number(totals?.closed7d) || 0;
  if (totals?.opened7d == null) {
    return `<span class="tk-net-badge is-stale" title="Opened timestamps unavailable in this snapshot">? net n/a (7d)</span>`;
  }
  const opened7d = Number(totals.opened7d) || 0;
  const net = opened7d - closed7d;
  const title = `${opened7d} opened minus ${closed7d} closed in the last 7 days`;
  if (net <= 0) {
    const label = net === 0 ? '0 net (7d)' : `−${Math.abs(net)} net (7d)`;
    return `<span class="tk-net-badge is-ok" title="${esc(title)}"><span aria-hidden="true">✓</span> ${esc(label)}</span>`;
  }
  return `<span class="tk-net-badge is-warn" title="${esc(title)}"><span aria-hidden="true">▲</span> +${net} net (7d)</span>`;
}

function statusDonutCard(snapshot) {
  const groups = resolveGroups(snapshot);
  const total = Number(snapshot?.totals?.total) || Object.values(groups).reduce((a, b) => a + b, 0);
  const open = snapshot?.totals?.open != null
    ? Number(snapshot.totals.open) || 0
    : Math.max(0, total - groups.completed - groups.cancelled);
  const donePct = total ? Math.round((groups.completed / total) * 100) : 0;

  const r = 68;
  const C = 2 * Math.PI * r;
  let offset = 0;
  const arcs = total > 0
    ? SEGMENTS.filter(([k]) => groups[k] > 0).map(([k, label, cls]) => {
      const n = groups[k];
      const len = (n / total) * C;
      const svg = `<circle class="tk-donut-seg ${cls}" cx="90" cy="90" r="${r}" stroke-dasharray="${len.toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"><title>${esc(label)}: ${n} (${esc(fmtShare(n, total))})</title></circle>`;
      offset += len;
      return svg;
    }).join('')
    : '';

  const rows = SEGMENTS
    .filter(([k]) => k !== 'other' || groups[k] > 0)
    .map(([k, label, cls]) => {
      const n = groups[k];
      const rowCls = n === 0 ? ' class="is-zero"' : '';
      return `<tr${rowCls}>
        <th scope="row"><i class="tk-swatch ${cls}" aria-hidden="true"></i>${esc(label)}</th>
        <td class="tk-num tk-count">${n}</td>
        <td class="tk-num tk-share">${esc(fmtShare(n, total))}</td>
      </tr>`;
    }).join('');

  return `<div class="tk-donut-wrap">
    <svg class="tk-donut" viewBox="0 0 180 180" role="img" aria-label="Status breakdown: ${donePct}% done, ${open} open of ${total} total tickets">
      <circle class="tk-donut-bezel" cx="90" cy="90" r="82"/>
      <circle class="tk-donut-track" cx="90" cy="90" r="${r}"/>
      <g transform="rotate(-90 90 90)">${arcs}</g>
      <circle class="tk-donut-inner" cx="90" cy="90" r="54"/>
      <text class="tk-donut-pct" x="90" y="84" text-anchor="middle">${donePct}%</text>
      <text class="tk-donut-sub" x="90" y="102" text-anchor="middle">${open} open</text>
      <text class="tk-donut-sub tk-donut-total" x="90" y="115" text-anchor="middle">${total} total</text>
    </svg>
    <table class="tk-donut-legend" aria-label="Ticket counts by status">
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function legend() {
  return `<div class="tk-legend">${SEGMENTS.map(([, label, cls]) =>
    `<span><i class="tk-swatch ${cls}"></i>${esc(label)}</span>`).join('')}</div>`;
}

function stackedBar(project) {
  const total = project.total || 1;
  const segs = SEGMENTS.filter(([k]) => project.groups[k] > 0).map(([k, label, cls]) => {
    const n = project.groups[k];
    return `<span class="tk-seg ${cls}" style="width:${((n / total) * 100).toFixed(2)}%" title="${esc(label)}: ${n}"></span>`;
  }).join('');
  return `<div class="tk-bar" role="img" aria-label="${esc(project.identifier)}: ${project.groups.completed} of ${project.total} done">${segs}</div>`;
}

function projectsCard(projects) {
  if (!projects.length) return emptyState('No projects matched PLANE_PROJECTS.');
  const rows = projects.map((p) => `<tr>
      <th scope="row">${esc(p.identifier)}${p.truncated ? ' <span class="tk-note" title="Issue list hit the page ceiling; counts are a lower bound">≥</span>' : ''}</th>
      <td class="tk-barcell">${stackedBar(p)}</td>
      <td class="tk-num">${p.open} open</td>
      <td class="tk-num">${p.pct}% done</td>
    </tr>`).join('');
  return `${legend()}<table class="tk-table"><tbody>${rows}</tbody></table>`;
}

function progressRow(label, sub, pct, markerPct) {
  const marker = markerPct == null ? '' : `<span class="tk-marker" style="left:${markerPct}%" title="Time elapsed ${markerPct}%"></span>`;
  return `<div class="tk-prow">
    <div class="tk-plabel"><strong>${esc(label)}</strong><span class="tk-sub">${esc(sub)}</span></div>
    <div class="tk-track"><span class="tk-fill" style="width:${Math.max(0, Math.min(100, pct))}%"></span>${marker}</div>
    <span class="tk-num">${pct}%</span>
  </div>`;
}

function cyclesCard(cycles) {
  if (!cycles.length) return emptyState('No cycle is running right now.');
  return `<p class="tk-sub">Fill = share done · tick = share of the cycle's time elapsed (fill left of the tick means behind schedule).</p>${cycles.map((c) =>
    progressRow(`${c.project} · ${c.name}`,
      `${c.completed}/${c.total} done${c.cancelled ? `, ${c.cancelled} cancelled` : ''} · ${c.daysLeft}d left (${fmtDate(c.start)} → ${fmtDate(c.end)})`,
      c.pct, c.elapsedPct)).join('')}`;
}

function modulesCard(modules) {
  if (!modules.length) return emptyState('No open modules.');
  return modules.map((m) => progressRow(`${m.project} · ${m.name}`,
    `${m.status}${m.target != null ? ` · target ${fmtDate(m.target)}` : ''}${m.total == null ? ' · no counts' : ` · ${m.completed ?? 0}/${m.total}`}`,
    m.pct ?? 0)).join('');
}

function weeklyChart(weekly = [], totals = {}) {
  if (!Array.isArray(weekly) || !weekly.length) {
    return emptyState('No weekly throughput data available.');
  }
  const W = 600, H = 200, padL = 34, padR = 10, padT = 16, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

  const series = weekly.map((w) => ({
    weekStart: w.weekStart,
    opened: Math.max(0, Number(w.opened) || 0),
    closed: Math.max(0, Number(w.closed) || 0),
  }));
  const hasWeeklyOpened = series.some((w) => w.opened > 0);
  const rawMax = Math.max(0, ...series.flatMap((w) => [w.opened, w.closed]));
  const yMax = Math.max(1, rawMax);
  const slotW = plotW / series.length;
  const groupPad = 6;
  const barGap = 2;
  const barW = Math.max(4, (slotW - groupPad * 2 - barGap) / 2);
  const barH = (v) => (v > 0 ? Math.max(2, (plotH * v) / yMax) : 0);
  const labelOffset = (series.length - 1) % 2;

  const gridLines = [
    `<line class="tk-gridline" x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}"/>`,
    `<text class="tk-wlab" x="${padL - 6}" y="${padT + 3}" text-anchor="end">${yMax}</text>`,
    yMax >= 2
      ? `<line class="tk-gridline" x1="${padL}" y1="${(padT + plotH / 2).toFixed(1)}" x2="${W - padR}" y2="${(padT + plotH / 2).toFixed(1)}"/><text class="tk-wlab" x="${padL - 6}" y="${(padT + plotH / 2 + 3).toFixed(1)}" text-anchor="end">${Math.round(yMax / 2)}</text>`
      : '',
    `<line class="tk-axis" x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}"/>`,
    `<text class="tk-wlab" x="${padL - 6}" y="${baseY + 3}" text-anchor="end">0</text>`,
  ].join('');

  const bars = series.map((w, i) => {
    const gx = padL + i * slotW + groupPad;
    const ox = gx;
    const cx = gx + barW + barGap;
    const oh = barH(w.opened);
    const ch = barH(w.closed);
    const oy = baseY - oh;
    const cy = baseY - ch;
    const dateFull = fmtDate(w.weekStart);
    const dateShort = dateFull.slice(5);
    const centerX = gx + barW + barGap / 2;
    return `<g class="tk-wgroup">
      <rect class="tk-wbar-opened" x="${ox.toFixed(1)}" y="${oy.toFixed(1)}" width="${barW.toFixed(1)}" height="${oh.toFixed(1)}" rx="1"><title>Week of ${esc(dateFull)}: ${w.opened} opened</title></rect>
      ${w.opened ? `<text class="tk-wval is-opened" x="${(ox + barW / 2).toFixed(1)}" y="${(oy - 3).toFixed(1)}" text-anchor="middle">${w.opened}</text>` : ''}
      <rect class="tk-wbar-closed" x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${barW.toFixed(1)}" height="${ch.toFixed(1)}" rx="1"><title>Week of ${esc(dateFull)}: ${w.closed} closed</title></rect>
      ${w.closed ? `<text class="tk-wval is-closed" x="${(cx + barW / 2).toFixed(1)}" y="${(cy - 3).toFixed(1)}" text-anchor="middle">${w.closed}</text>` : ''}
      ${i % 2 === labelOffset ? `<text class="tk-wlab" x="${centerX.toFixed(1)}" y="${H - 7}" text-anchor="middle">${esc(dateShort)}</text>` : ''}
    </g>`;
  }).join('');

  const opened7d = totals?.opened7d != null ? Number(totals.opened7d) || 0 : '—';
  const closed7d = Number(totals?.closed7d) || 0;
  const caption = hasWeeklyOpened
    ? 'ISO weeks (UTC, Monday start). Archived tickets are excluded; imported tickets may carry migration dates.'
    : 'No opened timestamps recorded in this 12-week window (closed bars shown). ISO weeks, UTC Monday start.';

  return `<div class="tk-chart-head">
      <div class="tk-chart-legend">
        <span><i class="tk-swatch seg-started" aria-hidden="true"></i>Opened</span>
        <span><i class="tk-swatch seg-done" aria-hidden="true"></i>Closed</span>
      </div>
      <span class="tk-velocity-summary">7d: <strong>${esc(opened7d)}</strong> opened · <strong>${esc(closed7d)}</strong> closed</span>
    </div>
    <svg class="tk-weekly" viewBox="0 0 ${W} ${H}" role="img" aria-label="Tickets opened and closed per week, last ${series.length} weeks">
      ${gridLines}${bars}
    </svg>
    <p class="tk-sub">${esc(caption)}</p>`;
}

function ticketsPage(gitVersion, state = {}) {
  const { configured, snapshot, errors = [], fetchedAt, stale, error } = state;
  let body;
  if (!configured) {
    body = emptyState('Ticket view not configured: set PLANE_BASE_URL and PLANE_API_KEY (viewer role) in the Heimdall environment.');
  } else if (!snapshot) {
    body = emptyState(`Plane is unreachable${error ? ` (${error})` : ''}. Retrying on the next page load.`, '▲');
  } else {
    const t = snapshot.totals;
    const warn = [];
    if (stale) warn.push(`Showing cached data${fetchedAt ? ` from ${formatAge(fetchedAt)}` : ''}${error ? ` — last refresh failed: ${error}` : ''}.`);
    if (errors.length) warn.push(`Could not refresh: ${errors.map((e) => e.project).join(', ')} (showing last known data where available).`);
    const topCharts = `<div class="tk-top-charts col-full">
      ${card({ title: 'Status breakdown', body: statusDonutCard(snapshot) })}
      ${card({ title: 'Opened vs Closed (weekly)', body: weeklyChart(snapshot.weekly, t) })}
    </div>`;
    body = `${warn.map((w) => `<p class="tk-warn">▲ ${esc(w)}</p>`).join('')}
      ${grid([
        {
          title: 'Overview',
          fullWidth: true,
          headExtra: netBadge(t),
          body: `<div class="kpi-row">${kpi(t.open, 'Open')}${kpi(t.inCycle, 'Open in current cycle')}${kpi(t.closed7d, 'Closed, 7 days')}${kpi(t.closed30d, 'Closed, 30 days')}${kpi(t.total, 'Total tracked')}</div>`,
        },
        topCharts,
        { title: 'Current cycles', body: cyclesCard(snapshot.cycles) },
        { title: 'Open modules / roadmap', body: modulesCard(snapshot.modules) },
        { title: 'Progress per project', fullWidth: true, body: projectsCard(snapshot.projects) },
      ])}`;
  }
  const content = `<div class="tickets-page">
    <div class="page-head"><h1 class="page-title">Tickets</h1>
    <p class="page-sub">Progress in the Plane ticket system — read-only aggregates, refreshed every 5 minutes.</p></div>
    ${body}</div>`;
  return pageShell({
    title: 'Heimdall — Tickets', active: '/tickets', gitVersion, content,
    head: `  <link rel="stylesheet" href="/css/tickets.css?v=${esc(gitVersion || 'dev')}">`,
  });
}

module.exports = { ticketsPage };
