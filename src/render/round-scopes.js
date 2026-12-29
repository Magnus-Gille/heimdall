'use strict';

/**
 * round-scopes.js — /code-health as small round scopes over a revision log.
 *
 * Pure string rendering from the view built by buildCodeHealthView(). It adds a
 * reading surface on top of the full evidence, which the page still renders
 * underneath. Measurements and worker opinion get separate terminals and are
 * never combined.
 */

const { esc } = require('./util');

const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const TRACE = Object.freeze({ complex_functions: 'temp', unused_candidates: 'h4', coverage: 'cpu', ci_first_attempt: 'ram', confirmed_regressions: 'red' });
const CUSTOM_TRACES = Object.freeze(['cpu', 'ram', 'temp', 'h4']);
const COLUMN = Object.freeze({ complex_functions: 'complex', unused_candidates: 'unused', coverage: 'coverage', ci_first_attempt: 'ci 1st', confirmed_regressions: 'regr' });
const MAX_LOG_ROWS = 13;

/** The bulged glass every terminal is drawn on. */
const GLASS_PATH = 'M40 14Q500 -10 960 14Q984 17 987 48Q1010 500 987 952Q984 983 960 986Q500 1010 40 986Q16 983 13 952Q-10 500 13 48Q16 17 40 14Z';
function glass(fill = '#07100b') {
  return `<svg class="glass" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"><path class="gl-o" d="${GLASS_PATH}"/><path class="gl-b" d="${GLASS_PATH}"/><path class="gl-s" d="${GLASS_PATH}" fill="${fill}"/></svg>`;
}

const day = (t) => { const d = new Date(t); return `${String(d.getUTCDate()).padStart(2, '0')} ${MON[d.getUTCMonth()]}`; };
const chord = (y) => Math.sqrt(Math.max(0, 440 * 440 - (y - 500) * (y - 500)));

const MAX_TICKS = 20;

function scale(values, percent) {
  const a = Math.min(...values);
  const b = Math.max(...values);
  const span = b - a;
  let step = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((s) => span / s <= 2.6) || Math.ceil(span / 3);
  if (!Number.isFinite(step) || step <= 0) step = 1;
  const lo = Math.max(0, Math.floor((a - step * 0.3) / step) * step);
  let hi = Math.ceil((b + step * 0.3) / step) * step;
  if (percent) hi = Math.min(100, hi);
  if (hi <= lo) hi = lo + step;
  const ticks = [];
  for (let v = lo; v <= hi && ticks.length < MAX_TICKS; ) {
    ticks.push(v);
    const next = v + step;
    if (!Number.isFinite(next) || next <= v) break;
    v = next;
  }
  return { lo, hi, ticks };
}

function sprintRangeText(m) {
  const s = Date.parse(m.start || m.at);
  const e = m.end ? Date.parse(m.end) : null;
  if (!Number.isFinite(s)) return '';
  if (Number.isFinite(e) && e >= s) return `${day(s)}–${day(e)}`;
  return day(s);
}

/** One scope. `win` is shared, so a moment has the same x on every scope. */
function scope(metric, slot, win, index = 0, sprintMarkers = []) {
  const k = TRACE[metric.id] || CUSTOM_TRACES[index % CUSTOM_TRACES.length];
  const pts = (slot?.series || []).map((p) => ({ ...p, t: Date.parse(p.at) })).filter((p) => Number.isFinite(p.t) && p.t >= win.from && p.t <= win.to);
  const name = metric.label;
  const grid = [0, 1, 2, 3, 4].map((i) => { const x = 190 + i * 165; const h = chord(x); return `M${x} ${(500 - h).toFixed(0)}V${(500 + h).toFixed(0)}`; }).join('');
  const face = (inner, over) => `<svg viewBox="0 0 1000 1000" aria-hidden="true"><circle class="bz" cx="500" cy="500" r="498"/><circle class="bz-in" cx="500" cy="500" r="458"/>${inner}</svg>${over}`;
  if (!pts.length) {
    const status = slot ? slot.status : 'not registered';
    const why = slot?.reason || (slot?.status === 'measured' ? 'No sample in this window.' : 'No value is reported.');
    return `<div class="rs t-${k}"><div class="rs-t" role="img" aria-label="${esc(`${name}: ${status}`)}">${face(`<path class="rs-g" d="${grid}"/>`, `<span class="rs-v">—</span><span class="rs-o">${esc(why)}</span>`)}</div><h2 class="disp">${esc(name)}</h2><p class="muted">${esc(status)}</p></div>`;
  }
  const last = pts[pts.length - 1];
  const unit = last.unit || '';
  const run = pts.filter((p) => p.segment === last.segment);   // a new tool or config starts a new series
  const sc = scale(pts.map((p) => p.value), unit === '%');
  const X = (t) => 190 + (win.to > win.from ? (t - win.from) / (win.to - win.from) : 1) * 620;
  const Y = (v) => 690 - (v - sc.lo) / (sc.hi - sc.lo) * 340;
  const line = pts.map((p, i) => `${i === 0 || pts[i - 1].segment !== p.segment ? 'M' : 'L'}${X(p.t).toFixed(1)} ${Y(p.value).toFixed(1)}`).join('');
  const breaks = pts.map((p, i) => (i && pts[i - 1].segment !== p.segment ? `M${((X(pts[i - 1].t) + X(p.t)) / 2).toFixed(1)} 330V710` : '')).join('');
  const sprintTicks = sprintMarkers
    .map((m) => Date.parse(m.start || m.at))
    .filter((t) => Number.isFinite(t) && t > win.from && t < win.to)
    .map((t) => `M${X(t).toFixed(1)} 330V710`)
    .join('');
  const delta = Number((last.value - run[0].value).toFixed(1));
  // An unqualified dead-code graph may show raw candidates but cannot headline an improvement trend.
  const unqualified = last.graphStatus === 'unqualified';
  const good = delta === 0 || unqualified || last.lowerIsBetter == null ? null : (last.lowerIsBetter ? delta < 0 : delta > 0);
  const show = (p) => (unit === '%' ? p.value.toFixed(1) : Number.isInteger(p.value) ? String(p.value) : p.value.toFixed(1));
  const note = (p) => `${day(p.t)} ${p.revision || ''}`.trim();
  const data = pts.map((p) => [p.at, Number(X(p.t).toFixed(1)), Number(Y(p.value).toFixed(1)), show(p), note(p)]);
  const trendWord = unqualified ? 'raw change, unqualified graph' : delta === 0 ? 'level' : good == null ? 'change' : good ? 'better' : 'worse';
  const deltaText = run.length < 2 ? 'one point in this series' : `${delta > 0 ? '+' : delta < 0 ? '−' : ''}${Math.abs(delta)}${unit} ${trendWord}`;
  return `<div class="rs t-${k}" data-points="${esc(JSON.stringify(data))}"><div class="rs-t" role="img" aria-label="${esc(`${name}: ${show(run[0])}${unit} to ${show(last)}${unit}`)}">${face(
    `<path class="rs-g" d="${grid}${sc.ticks.map((v) => { const y = Y(v); const h = chord(y); return `M${(500 - h).toFixed(0)} ${y.toFixed(1)}H${(500 + h).toFixed(0)}`; }).join('')}"/>${breaks ? `<path class="rs-k" d="${breaks}"/>` : ''}${sprintTicks ? `<path class="rs-sp" d="${sprintTicks}"/>` : ''}<path class="rs-c" d="M0 0"/><path class="rs-b" d="${line}"/><path class="rs-l" d="${line}"/><circle class="rs-d" cx="${X(last.t).toFixed(1)}" cy="${Y(last.value).toFixed(1)}" r="17"/>`,
    `<span class="rs-v"><b>${show(last)}</b><small>${esc(unit)}</small></span>${[sc.ticks[0], sc.ticks[sc.ticks.length - 1]].map((v) => `<span class="rs-y" style="top:${(Y(v) / 10).toFixed(1)}%">${v}</span>`).join('')}<span class="rs-n">${esc(note(last))}</span>`,
  )}</div><h2 class="disp">${esc(name)}</h2><p class="${good == null ? 'muted' : good ? 'is-ok' : 'is-warn'}">${esc(deltaText)}</p><p title="${esc(slot.value || '')}">${esc(String(slot.value || '').split(' · ')[0])}${unqualified ? ' · unqualified graph' : ''}</p></div>`;
}

function revisionLog(view, columns, area) {
  const rows = new Map();
  columns.forEach((c, i) => (c.slot?.series || []).forEach((p) => {
    const key = `${p.at}|${p.revision || ''}`;
    if (!rows.has(key)) rows.set(key, { at: p.at, revision: p.revision, cells: [] });
    rows.get(key).cells[i] = { text: `${p.unit ? p.value.toFixed(1) : p.value}${p.unit || ''}`, bad: c.metric.id === 'confirmed_regressions' && p.value > 0 };
  }));
  const all = [...rows.values()].sort((a, b) => b.at.localeCompare(a.at));
  const body = all.slice(0, MAX_LOG_ROWS).map((r) => `<tr data-at="${esc(r.at)}"><th scope="row" class="c-amber">${esc(r.revision || 'unknown')}</th><td class="l">${esc(day(Date.parse(r.at)))}</td>${columns.map((_, i) => `<td class="${r.cells[i]?.bad ? 'is-crit' : ''}">${r.cells[i] ? esc(r.cells[i].text) : '·'}</td>`).join('')}</tr>`).join('');
  const note = !all.length ? 'No measured point is retained in this window.' : `${all.length > MAX_LOG_ROWS ? `${all.length - MAX_LOG_ROWS} older rows. ` : ''}Point at a row to read every scope there. A dot means no value.`;
  return `<section class="tty" aria-label="Revision log">${glass()}<div class="tty-in"><h2 class="ln cmd">heimdall&gt; code-health --repo ${esc(view.repository.name)}${area ? ` --area ${esc(area)}` : ''} --last ${view.period.requestedDays}d</h2>
    ${all.length ? `<div class="lg-w"><table class="lg"><thead><tr><th scope="col">revision</th><th scope="col" class="l">observed</th>${columns.map((c) => `<th scope="col">${esc(COLUMN[c.metric.id] || c.metric.shortLabel || c.metric.label.slice(0, 12))}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>` : ''}
    <div class="ln muted lg-n">${note}</div></div></section>`;
}

function opinionLog(subjective) {
  const cells = (n) => '<i></i>'.repeat(Math.min(24, Math.max(0, n)));
  const dims = ['locate', 'understand', 'verify'].map((d) => { const v = subjective.helpfulFriction[d]; return `<span>${d}</span><span>${v.friction} ${cells(v.friction)}</span><span>${cells(v.helpful)} ${v.helpful}</span>`; }).join('');
  const line = (l, v) => `<div class="ln">${esc(String(l).slice(0, 34).padEnd(36))}${esc(v)}</div>`;
  const mods = subjective.recurrentModules.slice(0, 5);
  return `<section class="tty cy" aria-label="Worker observations">${glass('#061011')}<div class="tty-in"><h2 class="ln cmd">heimdall&gt; observations --rubric ${esc(subjective.rubric)}</h2>
    <p class="muted op-n">Worker opinion. Never combined with the measurements.</p>
    <div class="op"><span></span><span class="muted">friction</span><span class="muted">helpful</span>${dims}</div>
    <h3 class="ln cmd op-h">heimdall&gt; observations --modules</h3>${mods.length ? mods.map((m) => line(m.label, m.count)).join('') : '<div class="ln">(no results)</div>'}
    <h3 class="ln cmd op-h">heimdall&gt; observations --sample</h3>${line('worker samples', subjective.workerSamples)}${line('occurrences counted', subjective.observationOccurrences)}${line('conflicting, left out', subjective.conflictedOccurrences)}${line('participation rate', 'not available')}</div></section>`;
}

/** Scopes, log and opinion terminal for the whole page. */
function roundScopes(view) {
  const objective = view.objectiveAllAreas || view.objective;
  // A repository can register several code areas per metric (SagaScript has six).
  // One rack shows one area; the full evidence below still lists every area.
  const areas = [...new Set(objective.flatMap((metric) => metric.slots.map((slot) => slot.module)))];
  const measured = (area) => objective.filter((metric) => metric.slots.some((slot) => slot.module === area && slot.series.length)).length;
  const area = areas.includes(view.filters.module) ? view.filters.module : areas.slice().sort((a, b) => measured(b) - measured(a))[0];
  const allColumns = objective.map((metric) => ({
    metric,
    slot: metric.slots.find((slot) => slot.module === area)
      || (metric.custom ? null : metric.slots.find((slot) => slot.module === 'repository'))
      || null,
  }));
  // Hide unsupported slots (with no retained series) from the scope rack and
  // revision log so an area only shows metrics that actually apply to it.
  // Full evidence underneath still lists every registered slot.
  const withSlot = allColumns.filter((c) => c.slot);
  const activeColumns = withSlot.filter((c) => !(c.slot.status === 'unsupported' && (!c.slot.series || c.slot.series.length === 0)));
  const columns = activeColumns.length ? activeColumns : allColumns;
  const coreColumns = columns.filter((c) => !c.metric.custom);
  const customColumns = columns.filter((c) => c.metric.custom);
  // Keep the primary 5-gauge top row uncrowded when a repo adds custom quality
  // metrics on top of the core set; render custom metrics in a secondary strip
  // below (omitted entirely for repos that do not emit custom metrics).
  const splitSecondary = columns.length > 5 && coreColumns.length > 0 && customColumns.length > 0;
  const primaryColumns = splitSecondary ? coreColumns : columns;
  const secondaryColumns = splitSecondary ? customColumns : [];
  const colsAttr = (list) => (list.length <= 5 ? String(list.length) : 'many');
  const to = Date.parse(view.period.asOf);
  const from = Number.isFinite(Date.parse(view.period.since)) ? Date.parse(view.period.since) : to - view.period.requestedDays * 86400000;
  // Zoom to retained evidence: a year is requested more often than it exists.
  const first = Math.min(to, ...columns.flatMap((c) => (c.slot?.series || []).map((p) => Date.parse(p.at))).filter((t) => t >= from));
  const win = { from: first < to ? first : from, to };
  const kept = Object.fromEntries(['module', 'cohort'].map((k) => [k, view.filters[k]]).filter(([, v]) => v && v !== 'all'));
  const q = (over) => `/code-health?${new URLSearchParams({ repo: view.repository.name, days: String(view.period.requestedDays), ...(over.repo ? {} : kept), ...over })}`.replace(/&/g, '&amp;');
  const key = (href, label, on, aria) => `<a class="rkey" href="${href}" aria-label="${esc(aria)}"${on ? ' aria-current="true"' : ''}>${esc(label)}</a>`;
  const sprintMarkers = Array.isArray(view.sprintMarkers)
    ? view.sprintMarkers.filter((m) => m && typeof m.label === 'string' && (m.start || m.at)).slice(-8)
    : [];
  const sprintBar = sprintMarkers.length
    ? `\n    <div class="opts ch-sprints" aria-label="Sprint markers"><span>sprints</span>${sprintMarkers.map((m) => {
      const range = sprintRangeText(m);
      const text = range ? `${m.label} · ${range}` : m.label;
      return `<span class="ch-sp${m.active ? ' is-active' : ''}"${m.active ? ' aria-current="true"' : ''}>${esc(text)}</span>`;
    }).join('')}</div>`
    : '';
  const secondaryRack = secondaryColumns.length
    ? `\n    <section class="ch-extra" aria-label="Additional quality metrics"><h2 class="disp ch-extra-h">Additional quality metrics</h2><div class="rack is-secondary" data-cols="${colsAttr(secondaryColumns)}">${secondaryColumns.map((c, i) => scope(c.metric, c.slot, win, i, sprintMarkers)).join('')}</div></section>`
    : '';
  return `<div class="ch-top"><h1 class="disp">${esc(view.repository.name)}</h1>
      <div class="kset" role="group" aria-label="Repository">${(view.repositories || []).map((r) => key(q({ repo: r.name }), r.short, r.name === view.repository.name, r.label)).join('')}</div>
      <div class="kset" role="group" aria-label="Period">${view.filters.periods.map((d) => key(q({ days: String(d) }), `${d}D`, d === view.period.requestedDays, `${d} days`)).join('')}</div></div>
    ${areas.length > 1 ? `<nav class="opts ch-areas" aria-label="Code area"><span>area</span>${areas.map((a) => `<a class="opt" href="${q({ module: a })}"${a === area ? ' aria-current="true"' : ''}>${esc(a)}</a>`).join('')}</nav>` : ''}${sprintBar}
    <div class="rack" data-cols="${colsAttr(primaryColumns)}">${primaryColumns.map((c, i) => scope(c.metric, c.slot, win, i, sprintMarkers)).join('')}</div>${secondaryRack}
    <div class="duo">${revisionLog(view, columns, areas.length > 1 ? area : null)}${opinionLog(view.subjective)}</div>`;
}

module.exports = { roundScopes, glass };
