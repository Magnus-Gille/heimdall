/* Heimdall command deck client. No chart library: the tube, the gauges and the
   flat scope are SVG drawn from the existing endpoints.
     GET /api/telemetry/history?host&range&points[&from&to]
     GET /api/command/projects
     GET /api/alerts */
/* global AbortController */
'use strict';

(function () {
  const MIN = 60000, HR = 3600000, DAY = 86400000, TAU = Math.PI * 2;
  const RANGE = { '6h': 6 * HR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const f1 = (v) => (num(v) ? v.toFixed(1) : '—');
  const p2 = (n) => String(n).padStart(2, '0');
  const pad = (s, n) => `${String(s)} `.padEnd(n);
  const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const stamp = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
  const dayLab = (t) => { const d = new Date(t); return `${p2(d.getUTCDate())} ${MON[d.getUTCMonth()]}`; };
  const dur = (ms) => { const m = Math.round(ms / MIN); if (m < 60) return `${m}m`; const h = Math.floor(m / 60); return h < 48 ? `${h}h ${p2(m % 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`; };
  const WORD = { online: 'online', stale: 'stale', offline: 'offline', sleeping: 'asleep', nodata: 'no data' };
  const st = (s) => (WORD[s] ? s : 'nodata');
  const META = {
    temp_cpu_c: { k: 'temp', label: 'temp', name: 'Temperature', unit: '°C', lo: 20, hi: 90, warn: 65, crit: 75, plo: 35, phi: 80 },
    cpu_pct: { k: 'cpu', label: 'cpu', name: 'CPU', unit: '%', lo: 0, hi: 100, warn: 75, crit: 90, plo: 0, phi: 100 },
    ram_used_pct: { k: 'ram', label: 'ram', name: 'Memory', unit: '%', lo: 0, hi: 100, warn: 80, crit: 90, plo: 0, phi: 100 },
  };
  const level = (v, m) => (!num(v) ? '' : v >= META[m].crit ? 'is-crit' : v >= META[m].warn ? 'is-warn' : '');

  async function getJson(url, opts) {
    const res = await fetch(url, { cache: 'no-store', ...opts });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function readSeed(id) {
    const el = $(id);
    if (!el) return null;
    try {
      const raw = el.content ? el.content.textContent : el.textContent;
      el.remove();
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  /* ---------- geometry ----------------------------------------------------- */
  const pol = (r, u, c = 500) => `${(c + r * Math.sin(u * TAU)).toFixed(1)} ${(c - r * Math.cos(u * TAU)).toFixed(1)}`;
  function arc(r, a, b, c = 500) {                       // u is in turns, 0 at the top, clockwise
    if (!(b > a)) return '';
    const n = Math.max(1, Math.ceil((b - a) / 0.45));
    let d = `M${pol(r, a, c)}`;
    for (let i = 1; i <= n; i++) d += `A${r} ${r} 0 0 1 ${pol(r, a + (b - a) * i / n, c)}`;
    return d;
  }
  const garc = (r, v) => arc(r, -0.375, -0.375 + 0.75 * Math.max(0, Math.min(1, v)), 50);
  const FULL = garc(41, 1), FULL_T = garc(35.5, 1);
  const path = (cls, d) => (d ? `<path class="${cls}" d="${d}"/>` : '');
  const svg = (cls, inner, extra = '') => `<svg class="${cls}" viewBox="0 0 1000 1000" aria-hidden="true"${extra}>${inner}</svg>`;

  const STEPS = [MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HR, 2 * HR, 3 * HR, 6 * HR, 12 * HR, DAY, 2 * DAY, 3 * DAY, 5 * DAY];
  function ticks(from, to) {
    const span = to - from, step = STEPS.find((s) => span / s <= 12) || 10 * DAY, major = [], minor = [];
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
      const d = new Date(t), day = step >= DAY || t % DAY === 0;
      major.push({ t, day: t % DAY === 0, label: day ? dayLab(t) : `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` });
    }
    for (let t = Math.ceil(from / (step / 4)) * (step / 4); t <= to; t += step / 4) minor.push(t);
    return { major, minor };
  }
  const time = (p) => (typeof p.x === 'number' ? p.x : Date.parse(p.x));
  /* The pen lifts wherever availability says the host was not reporting, so the
     trace and the ring agree, and uneven downsampling cannot fake a gap. */
  function trace(points, segs, from, to, xy) {
    const down = (segs || []).filter((s) => s.state !== 'online');
    let d = '', prev = null;
    for (const p of points || []) {
      const t = time(p);
      if (!num(p.y) || !(t >= from && t <= to)) continue;
      d += `${prev == null || down.some((s) => s.from < t && s.to > prev) ? 'M' : 'L'}${xy(t, p.y)}`;
      prev = t;
    }
    return d;
  }
  function nearest(points, t) {
    let best = null, gap = Infinity;
    for (const p of points || []) { const g = Math.abs(time(p) - t); if (num(p.y) && g < gap) { gap = g; best = p.y; } }
    return best;
  }

  /* ---------- shared state: the terminal, the tube and the manifest drive each other */
  const bus = { scope: null, ops: null };

  function startClock() {
    const el = $('cmd-clock');
    if (!el) return;
    const tick = () => { el.textContent = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}Z`; };
    tick();
    setInterval(tick, 1000);
  }

  /* ---------- SEC-01: tube, gauges, flat scope ------------------------------ */
  function initScope() {
    const root = $('hw-console');
    if (!root) return;
    const flat = $('hw-flat'), tube = $('hw-tube'), hit = $('hw-hit'), fhit = $('hw-fhit');
    const s = { host: 'all', metric: 'temp_cpu_c', range: '24h', from: null, to: null, open: false, seq: 0, ctrl: null, data: null, drag: null, cur: null, wheel: null, colour: new Map() };
    const single = () => s.host !== 'all';
    const colour = (h) => { if (!s.colour.has(h)) s.colour.set(h, `h${s.colour.size % 5 + 1}`); return s.colour.get(h); };
    const win = () => (s.from != null ? [s.from, s.to] : [s.data.window.from, s.data.window.to]);
    /* At 24h the top of the tube is 00:00 UTC, so an hour keeps its place. Other windows end at the top. */
    const turn = (t) => { const [a, b] = win(); return (t - (s.from == null && s.range === '24h' ? Math.floor(b / DAY) * DAY : b)) / (b - a); };
    const segsOf = (h) => h?.availability?.segments || [];
    const clip = (h) => { const [a, b] = win(); return segsOf(h).filter((x) => x.to > a && x.from < b).map((x) => ({ state: st(x.state), from: Math.max(a, x.from), to: Math.min(b, x.to) })); };

    function applyData(data) {
      s.data = data;
      // by name, not by server order: that order follows host state and would re-deal the colours
      (data.availableHosts || []).map((h) => h.hostname).sort().forEach(colour);
      draw();
      if (bus.tty) bus.tty.redraw();
    }

    async function load() {
      if (s.ctrl) s.ctrl.abort();
      const ctrl = new AbortController(), seq = ++s.seq;
      s.ctrl = ctrl;
      const q = new URLSearchParams({ host: s.host, range: s.range, points: '240' });
      if (s.from != null) { q.set('from', String(Math.round(s.from))); q.set('to', String(Math.round(s.to))); }
      try {
        const data = await getJson(`/api/telemetry/history?${q}`, { signal: ctrl.signal });
        if (seq !== s.seq) return;
        applyData(data);
      } catch (err) {
        if (err.name === 'AbortError' || seq !== s.seq) return;
        $('hw-core').innerHTML = `<small>telemetry</small><b class="is-crit">—</b><em>${esc(err.message)}</em>`;
      }
    }

    function channels() {
      const hosts = s.data.hosts || [];
      if (s.metric === 'stack' && single()) return Object.keys(META).map((m) => ({ k: META[m].k, h: hosts[0], m, l: META[m].label }));
      return hosts.map((h) => ({ k: single() ? META[s.metric].k : colour(h.hostname), h, m: s.metric, l: h.label || h.hostname }));
    }
    /* Scales widen for real readings outside the usual band, and never shrink. */
    function scale(chans, lo, hi, step) {
      const v = chans.flatMap((c) => (c.h?.series?.[c.m] || []).map((p) => p.y)).filter(num);
      return v.length ? [Math.min(lo, Math.floor(Math.min(...v) / step) * step), Math.max(hi, Math.ceil(Math.max(...v) / step) * step)] : [lo, hi];
    }

    function gauges() {
      const list = s.data.availableHosts || [], n = list.length + 1, step = n <= 7 ? 18.4 : 129 / n, d = Math.round(128 * Math.min(1, step / 18.4));
      const pos = (i) => { const a = (180 + (n - 1) / 2 * step - i * step) * Math.PI / 180; return `left:${Math.round(524 + 440 * Math.cos(a) - d / 2)}px;top:${Math.round(384 + 440 * Math.sin(a) - d / 2)}px;${d < 128 ? `width:${d}px;height:${d}px;` : ''}`; };
      const t = s.cur != null ? win()[0] + (win()[1] - win()[0]) * s.cur : null, series = new Map((s.data.hosts || []).map((h) => [h.hostname, h]));
      const up = list.filter((h) => h.state === 'online').length;
      const face = (g, k, name, big, w, sub, on, host, aria, arcs) => (at) => `<button type="button" class="gauge ${k}" data-host="${esc(host)}" aria-pressed="${on}" aria-label="${esc(aria)}"${at}><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="gz" cx="50" cy="50" r="48"/>${arcs}</svg><span class="g-in"><span class="nm">${esc(name)}</span><b class="${w}">${esc(big)}</b><span>${esc(sub)}</span></span></button>`;
      const faces = [face(0, 't-h1', 'all hosts', `${up}/${list.length}`, '', 'reporting', !single(), 'all', `All hosts, ${up} of ${list.length} reporting`, path('g-tr', FULL) + path('g-cpu', garc(41, list.length ? up / list.length : 0)))];
      list.forEach((h, i) => {
        const full = series.get(h.hostname), seg = t != null && full ? segsOf(full).find((x) => t >= x.from && t <= x.to) : null, z = seg ? st(seg.state) : st(h.state), live = z === 'online';
        const T = !live ? null : t != null && full ? nearest(full.series?.temp_cpu_c, t) : h.temp_cpu_c, C = !live ? null : t != null && full ? nearest(full.series?.cpu_pct, t) : h.cpu_pct;
        const big = !live ? WORD[z] : num(T) ? `${T.toFixed(0)}°` : 'no temp', sub = !live ? 'no reading' : num(C) ? `cpu ${C.toFixed(0)}%` : 'cpu —';
        faces.push(face(i, `t-${colour(h.hostname)}`, h.label || h.hostname, big, live && num(T) ? '' : `w ${z === 'offline' ? 'is-crit' : ''}`, sub, s.host === h.hostname, h.hostname, `${h.label || h.hostname}, ${WORD[z]}${num(T) ? `, ${T.toFixed(0)} degrees` : ''}${num(C) ? `, CPU ${C.toFixed(0)} percent` : ''}`,
          path('g-tr', FULL) + path(`g-cpu ${level(C, 'cpu_pct')}`, num(C) ? garc(41, C / 100) : '') + path('g-tt', FULL_T) + path(`g-tmp ${level(T, 'temp_cpu_c')}`, num(T) ? garc(35.5, (T - 20) / 70) : '')));
      });
      const held = document.activeElement?.closest?.('.gauge'), back = held && [held.parentElement.id, held.dataset.host];
      $('hw-hosts').innerHTML = faces.map((f, i) => f(` style="${pos(i)}"`)).join('');
      if (s.open) $('hw-fhosts').innerHTML = faces.map((f) => f('')).join('');
      if (back) [...$(back[0]).children].find((b) => b.dataset.host === back[1])?.focus();
    }

    function core() {
      const [a, b] = win(), el = $('hw-core');
      if (s.drag && Math.abs(s.drag[1] - s.drag[0]) > 0.004) { el.innerHTML = `<small>zoom to</small><b>${dur((b - a) * Math.abs(s.drag[1] - s.drag[0]))}</b><em>release</em>`; return; }
      if (s.cur != null) { const t = a + (b - a) * s.cur; el.innerHTML = `<small>${dayLab(t)}</small><b>${stamp(t).slice(11)}</b><em>UTC</em>`; return; }
      const live = (s.data.hosts || []).filter((h) => num(h.latest?.temp_cpu_c) && (single() || h.state === 'online')).sort((x, y) => y.latest.temp_cpu_c - x.latest.temp_cpu_c)[0];
      el.innerHTML = live ? `<small>${single() ? 'cpu temp' : 'hottest'}</small><b class="${level(live.latest.temp_cpu_c, 'temp_cpu_c') === 'is-crit' ? 'is-crit' : ''}">${f1(live.latest.temp_cpu_c)}°</b><em>${esc(live.label)}</em>` : '<small>temperature</small><b>—</b><em>no reading</em>';
    }
    function overlay() {
      const [a, b] = win(), at = (f) => turn(a + (b - a) * f), hand = turn(b);
      let d = path('hand-b', `M${pol(124, hand)}L${pol(462, hand)}`) + path('hand', `M${pol(124, hand)}L${pol(462, hand)}`);
      if (s.cur != null) d += path('curh', `M${pol(124, at(s.cur))}L${pol(442, at(s.cur))}`);
      if (s.drag) { const p = Math.min(...s.drag), q = Math.max(...s.drag); if (q - p > 0.004) d += path('lockw', `${arc(442, at(p), at(q))}L${pol(126, at(q))}${Array.from({ length: 24 }, (_, i) => `L${pol(126, at(q) + (at(p) - at(q)) * (i + 1) / 24)}`).join('')}Z`); }
      $('hw-over').innerHTML = d;
      const c = $('hw-fcur'), l = $('hw-flock');
      c.hidden = s.cur == null; c.style.left = `${(s.cur || 0) * 100}%`;
      const p = s.drag ? Math.min(...s.drag) : 0, q = s.drag ? Math.max(...s.drag) : 0;
      l.hidden = q - p <= 0.004; l.style.left = `${p * 100}%`; l.style.width = `${(q - p) * 100}%`; l.firstElementChild.textContent = dur((b - a) * (q - p));
      $('hw-foot').textContent = s.cur == null ? 'drag or pinch to zoom · dbl-click / R resets' : `${stamp(a + (b - a) * s.cur)}  ${channels().map((ch) => { const t = a + (b - a) * s.cur, g = segsOf(ch.h).find((x) => t >= x.from && t < x.to && x.state !== 'online'); return `${ch.l} ${g ? WORD[st(g.state)] : f1(nearest(ch.h?.series?.[ch.m], t))}`; }).join('  ')}`;
    }

    function drawTube() {
      const [a, b] = win(), hosts = s.data.hosts || [], chans = channels(), stack = s.metric === 'stack' && single(), one = single(), M = stack ? { plo: 0, phi: 100 } : META[s.metric];
      const [lo, hi] = stack ? [0, 100] : scale(chans, M.plo, M.phi, 5), gap = Math.min(17, 85 / Math.max(1, hosts.length)), rIn = 142, rOut = one ? 372 : 430 - gap * (hosts.length - 1) - 22;
      const R = (v) => rIn + (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * (rOut - rIn), tk = ticks(a, b), vals = [];
      for (let v = Math.ceil((lo + 1) / 10) * 10; v < hi; v += 10) vals.push(v);
      const pc = (r, u) => `left:${(50 + r / 10 * Math.sin(u * TAU)).toFixed(2)}%;top:${(50 - r / 10 * Math.cos(u * TAU)).toFixed(2)}%`;
      const rings = hosts.map((h, i) => { const r = one ? 408 : 430 - i * gap; return clip(h).map((x) => path(`r-${x.state}`, arc(r, turn(x.from), turn(x.to)))).join(''); }).join('');
      const hand = ((turn(b) % 1 + 1) % 1 * 360).toFixed(2), mask = `conic-gradient(from ${hand}deg, rgba(0,0,0,.5), #000)`;
      tube.innerHTML = svg('', `<circle class="bz" cx="500" cy="500" r="498"/><circle class="bz-in" cx="500" cy="500" r="446"/>`
          + path('pg-m', tk.minor.map((t) => `M${pol(448, turn(t))}L${pol(453, turn(t))}`).join('')) + path('pg-t', tk.major.map((t) => `M${pol(448, turn(t.t))}L${pol(458, turn(t.t))}`).join(''))
          + path('pg', vals.map((v) => arc(R(v), 0, 1)).join('') + tk.major.map((t) => `M${pol(126, turn(t.t))}L${pol(rOut + 6, turn(t.t))}`).join(''))
          + (stack ? '' : path('pg-w', arc(R(M.warn), 0, 1)) + path('pg-c', arc(R(M.crit), 0, 1))))
        + `<div class="persist" style="-webkit-mask-image:${mask};mask-image:${mask}">${chans.map((c) => { const d = trace(c.h?.series?.[c.m], segsOf(c.h), a, b, (t, v) => pol(R(v), turn(t))); return svg(`t-${c.k}`, path('pt-b', d) + path('pt', d)); }).join('')}</div>${svg('', rings)}`
        + svg('', '', ' id="hw-over"')
        + vals.filter((v) => v % 20 === 0).map((v) => `<span class="rl" style="${pc(R(v), 0.25)}">${v}<em>${stack ? '' : M.unit}</em></span>`).join('')
        + (stack ? '' : `<span class="rl c-amber" style="${pc(R(M.warn), 0.29)}">${M.warn}</span><span class="rl c-red" style="${pc(R(M.crit), 0.29)}">${M.crit}</span>`)
        + `<div>${tk.major.map((t) => `<span class="bl${t.day ? ' day' : ''}" style="${pc(476, turn(t.t))}">${t.label.replace(':00', '')}</span>`).join('')}</div><div class="core" id="hw-core"></div>`;
      tube.setAttribute('aria-label', `${stack ? 'Temperature, CPU and memory' : M.name} for ${one ? s.host : 'all hosts'}, ${stamp(a)} to ${stamp(b)} UTC`);
    }

    function drawFlat() {
      const [a, b] = win(), hosts = s.data.hosts || [], chans = channels(), stack = s.metric === 'stack' && single(), M = stack ? {} : META[s.metric];
      const [lo, hi] = stack ? [0, 100] : scale(chans, M.lo, M.hi, 10), pc = (t) => (t - a) / (b - a) * 100, y = (v) => (1 - (v - lo) / (hi - lo)) * 1000, tk = ticks(a, b);
      const lim = stack ? [] : [[M.warn, 'caution', 'warn', 'c-amber'], [M.crit, 'critical', 'crit', 'c-red']], ys = [];
      for (let v = lo; v <= hi; v += 10) ys.push(v);
      flat.style.setProperty('--rows', String(hosts.length));
      flat.querySelectorAll('.hw-rb').forEach((e) => e.remove());
      $('hw-rbcap').insertAdjacentHTML('afterend', hosts.map((h) => {
        const v = h.availability || {}, pct = v.uptimePct == null ? '—' : `${f1(v.uptimePct)}%`;
        return `<div class="rb-host hw-rb">${esc(h.label)}</div><div class="rb-track hw-rb" role="img" aria-label="${esc(`${h.label} availability ${pct}`)}">${clip(h).map((x) => `<span class="rb-seg g-${x.state}" title="${esc(`${h.label} ${WORD[x.state]} ${stamp(x.from)} to ${stamp(x.to)} (${dur(x.to - x.from)})`)}" style="left:${pc(x.from).toFixed(3)}%;width:${(pc(x.to) - pc(x.from)).toFixed(3)}%"></span>`).join('')}</div><div class="rb-stat hw-rb"><b>${pct}</b><span>${v.outageCount || 0} OUT</span></div>`;
      }).join(''));
      $('hw-arg').textContent = `metrics --host ${s.host} --last ${s.from != null ? dur(b - a) : s.range}`;
      $('hw-yl').innerHTML = lim.map((l) => `<span class="${l[3]}" style="top:${y(l[0]) / 10}%"><em>${l[1]} </em>${l[0]}</span>`).join('') + ys.filter((v) => !lim.some((l) => l[0] === v)).map((v) => `<span class="${stack ? 'c-green' : ''}" style="top:${y(v) / 10}%">${v} ${stack ? '%' : M.unit}</span>`).join('');
      $('hw-x').innerHTML = tk.major.map((t) => `<span class="${t.day ? 'day' : ''}" style="left:${pc(t.t).toFixed(2)}%">${t.label}</span>`).join('');
      const X = (t) => (pc(t) * 10).toFixed(1), wide = ' preserveAspectRatio="none"';
      let minor = tk.minor.map((t) => `M${X(t)} 0V14M${X(t)} 986V1000`).join('');
      for (let v = lo; v <= hi; v += 2) minor += `M0 ${y(v).toFixed(1)}H5M995 ${y(v).toFixed(1)}H1000`;
      $('hw-scope').innerHTML = svg('', path('gr-major', tk.major.map((t) => `M${X(t.t)} 0V1000`).join('') + ys.map((v) => `M0 ${y(v).toFixed(1)}H1000`).join('')) + path('gr-minor', minor) + lim.map((l) => path(`gr-${l[2]}`, `M0 ${y(l[0]).toFixed(1)}H1000`)).join(''), wide)
        + (single() && hosts[0] ? clip(hosts[0]).filter((x) => x.state === 'offline').map((x) => `<span class="outage" style="left:${pc(x.from)}%;width:${pc(x.to) - pc(x.from)}%"></span>`).join('') : '')
        + chans.map((c) => { const d = trace(c.h?.series?.[c.m], segsOf(c.h), a, b, (t, v) => `${X(t)} ${y(v).toFixed(1)}`); return svg(`t-${c.k}`, path('tr-bloom', d) + path('tr', d), wide); }).join('');
      let yr;
      if (stack) yr = ys.filter((v) => v % 20 === 0).map((v) => ({ k: 'temp', p: y(v) / 10, l: `${v} °C`, v: '' }));
      else {
        yr = chans.map((c) => { const pts = c.h?.series?.[c.m] || [], v = pts.length ? pts[pts.length - 1].y : null; return { k: c.k, l: c.l, v: f1(v), p: num(v) ? Math.min(98, y(v) / 10) : 98 }; }).sort((p, q) => p.p - q.p);
        for (let i = 1; i < yr.length; i++) yr[i].p = Math.max(yr[i].p, yr[i - 1].p + 5);
        for (let i = yr.length - 1, cap = 98; i >= 0 && yr[i].p > cap; i--, cap -= 5) yr[i].p = cap;
      }
      $('hw-yr').innerHTML = yr.map((r) => `<span class="tl t-${r.k}" style="top:${r.p.toFixed(2)}%"><em>${esc(r.l)}</em><b>${r.v}</b></span>`).join('');
      $('hw-from').textContent = stamp(a); $('hw-to').textContent = stamp(b);
    }

    function draw() {
      if (!s.data) return;
      root.classList.toggle('one', single());
      drawTube(); if (s.open) drawFlat(); gauges(); core(); overlay();
      document.querySelectorAll('[data-metric]').forEach((x) => x.setAttribute('aria-pressed', x.dataset.metric === s.metric));
      document.querySelectorAll('[data-range]').forEach((x) => x.setAttribute('aria-pressed', s.from == null && x.dataset.range === s.range));
      document.querySelectorAll('[data-act="reset"]').forEach((x) => { x.disabled = s.from == null; });
    }
    let frame = 0;
    const hover = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (s.data) { gauges(); core(); overlay(); } }); };

    const api = {
      state: s, win, segsOf,
      host(h) { s.host = h; s.metric = single() ? 'stack' : (s.metric === 'stack' ? 'temp_cpu_c' : s.metric); s.cur = null; load(); },
      metric(m) {
        const prevHost = s.host;
        s.metric = m;
        if (m === 'stack' && !single()) s.host = s.data?.availableHosts?.[0]?.hostname || 'all';
        if (s.metric === 'stack' && !single()) s.metric = 'temp_cpu_c';
        if (s.data && s.host === prevHost) draw();
        else load();
      },
      range(r) { s.range = r; s.from = s.to = null; load(); },
      reset() { if (s.from != null) { s.from = s.to = null; load(); } },
      zoom(a, b, wait) {
        const now = Date.now();
        const maxSpan = RANGE[s.range] || DAY;
        const earliest = now - Math.max(maxSpan, 30 * DAY);
        let span = b - a;
        // Zooming back out to the full preset window snaps cleanly to unzoomed instead of drifting past the data.
        if (span >= maxSpan * 0.98) {
          if (s.from != null) { s.from = s.to = null; s.cur = null; draw(); clearTimeout(s.wheel); s.wheel = setTimeout(load, wait || 0); }
          return;
        }
        span = Math.max(5 * MIN, Math.min(maxSpan, span));
        if (b > now) { b = now; a = b - span; }
        if (a < earliest) { a = earliest; b = Math.min(now, a + span); }
        s.from = a; s.to = b; s.cur = null; draw();        // show what is held at once, refine when the data lands
        clearTimeout(s.wheel); s.wheel = setTimeout(load, wait || 0);
      },
      flat(open) {
        s.open = open == null ? !s.open : open; flat.hidden = !s.open; s.cur = null; draw();
        (s.open ? $('hw-close') : $('hw-expand')).focus();
      },
    };
    bus.scope = api;

    document.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.host) api.host(b.dataset.host);
      else if (b.dataset.metric) api.metric(b.dataset.metric);
      else if (b.dataset.range) api.range(b.dataset.range);
      else if (b.dataset.act === 'reset') api.reset();
      else if (b.dataset.act === 'flat') api.flat();
    });
    const lin = (e) => { const r = fhit.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); };
    const rot = (e) => { const r = hit.getBoundingClientRect(), a = Math.atan2(e.clientX - r.left - r.width / 2, -(e.clientY - r.top - r.height / 2)) / TAU; return ((a - turn(win()[1])) % 1 + 2) % 1; };
    [[hit, rot], [fhit, lin]].forEach(([el, frac]) => {
      const end = (go) => () => {
        if (!s.drag) return;
        const p = Math.min(...s.drag), q = Math.max(...s.drag), [a, b] = win(), span = b - a;
        s.drag = null;
        if (go && q - p > 0.015 && (q - p) * span >= 5 * MIN) api.zoom(a + span * p, a + span * q); else hover();
      };
      el.addEventListener('pointerdown', (e) => { if (e.button || !s.data) return; el.setPointerCapture(e.pointerId); const u = frac(e); s.drag = [u, u]; s.cur = null; hover(); });
      el.addEventListener('pointermove', (e) => {
        if (!s.data) return;
        const u = frac(e);
        if (!s.drag) s.cur = u;
        else if (el !== hit || Math.abs(u - s.drag[1]) < 0.5) s.drag[1] = u;     // do not jump across the hand
        hover();
      });
      el.addEventListener('pointerup', end(true));
      el.addEventListener('pointercancel', end(false));
      el.addEventListener('pointerleave', () => { if (!s.drag) { s.cur = null; hover(); } });
      el.addEventListener('dblclick', api.reset);
      el.addEventListener('wheel', (e) => {
        if (!e.deltaY || !s.data) return;
        // On the main page round tube, require Ctrl/Meta (trackpad pinch-to-zoom) so normal
        // page scrolling never accidentally hijacks scroll or zooms out of the data window.
        if (el === hit && !e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const [a, b] = win(), maxSpan = RANGE[s.range] || DAY, u = frac(e), t = a + (b - a) * u;
        const factor = e.deltaY < 0 ? 0.8 : 1.25;
        const span = Math.max(5 * MIN, Math.min(maxSpan, (b - a) * factor));
        api.zoom(t - span * u, t + span * (1 - u), 250);   // the server allows 100 requests a minute
      }, { passive: false });
    });
    document.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
      const k = e.key.toLowerCase();
      if (k === 'f') api.flat(); else if (k === 'r') api.reset(); else if (k === 'escape' && s.open) api.flat(false);
    });
    const seed = readSeed('hw-seed');
    if (seed) applyData(seed);
    else load();
    setInterval(() => { if (!s.drag && s.from == null) load(); }, 60000);
  }

  /* ---------- SEC-02: manifest terminal and project dial --------------------- */
  function initOps() {
    const root = $('proj-deck');
    if (!root) return;
    const s = { filter: 'all', sort: 'open', q: '', sel: null, data: null };
    const grade = (v, ok, warn) => (!num(v) ? 'is-dim' : v >= ok ? 'is-ok' : v >= warn ? 'is-warn' : 'is-crit');
    const deploy = (d) => (!d ? ['·', 'is-dim'] : d.state === 'drift' ? [d.behind ? `${d.behind} behind` : 'behind', 'is-warn'] : d.state === 'up-to-date' ? ['synced', ''] : d.state === 'ahead' ? ['ahead', 'is-warn'] : ['unknown', 'is-dim']);
    const pct = (v) => Math.max(0, Math.min(100, Math.round(v || 0)));

    function row(p) {
      const t = p.tickets, c = p.codeHealth?.measured ? p.codeHealth : null, wk = t?.weekly || [], peak = Math.max(1, ...wk.map((w) => w.closed || 0)), cy = t?.activeCycle, d = deploy(p.deploy), dot = '<span class="is-dim">·</span>', v = (x, u = '') => (num(x) ? `${x}${u}` : dot);
      return `<tr class="${s.sel === p.id ? 'on' : ''}" data-id="${esc(p.id)}"><th scope="row" class="l"><button type="button" class="pid" data-id="${esc(p.id)}" aria-pressed="${s.sel === p.id}">${esc(p.id)}</button></th><td class="l x">${esc(p.repo)}</td><td class="l x ${d[1]}">${d[0]}</td><td class="c-text">${t ? `${t.truncated ? '≥' : ''}${t.open}` : dot}</td><td>${t ? t.inProgress : dot}</td><td class="c-green">${t ? f1(t.runratePerWeek) : dot}</td><td class="x">${t ? t.closed7d : dot}</td><td class="x">${t ? t.closed30d : dot}</td>
        <td class="l">${wk.length ? `<span class="sp" role="img" aria-label="Closed per week, oldest first: ${wk.map((w) => w.closed || 0).join(', ')}">${wk.map((w) => `<i title="Week of ${new Date(w.weekStart).toISOString().slice(0, 10)}: ${w.closed || 0}" style="height:${w.closed ? Math.max(2, Math.round(w.closed / peak * 15)) : 1}px"></i>`).join('')}</span>` : dot}</td>
        <td class="l x">${cy ? `<span class="cb" role="img" aria-label="${pct(cy.pct)} percent done at ${pct(cy.elapsedPct)} percent of the time"><i style="width:${pct(cy.pct)}%"></i><u style="left:${pct(cy.elapsedPct)}%"></u></span> ${String(pct(cy.pct)).padStart(3)}%` : '<span class="is-dim">none</span>'}</td>
        <td class="${grade(c?.coveragePct, 70, 45)}">${v(c?.coveragePct, '%')}</td><td class="${grade(c?.ciFirstAttemptPct, 85, 65)}">${v(c?.ciFirstAttemptPct, '%')}</td><td class="x ${c?.complexAbove ? 'is-warn' : ''}">${v(c?.complexAbove)}</td><td class="x"${c && num(c.unusedCandidates) && c.unusedGraphStatus !== 'qualified' ? ' title="unused candidates: unqualified graph"' : ''}>${c ? `${v(c.unusedCandidates)}${num(c.unusedCandidates) && c.unusedGraphStatus !== 'qualified' ? '*' : ''}/${v(c.confirmedRegressions)}` : dot}</td></tr>`;
    }

    function dial(p) {
      const t = p?.tickets, c = p?.codeHealth?.measured ? p.codeHealth : null, wk = t?.weekly || [], n = wk.length || 8, peak = Math.max(1, ...wk.map((w) => w.closed || 0)), cy = t?.activeCycle;
      const spoke = (i, len) => (len > 0 ? `M${pol(182, i / n + 0.5 / n)}L${pol(182 + len, i / n + 0.5 / n)}` : ''), q = (v, a, b) => (v >= a ? 'ok' : v >= b ? 'warn' : 'crit');
      const ring = (r, v, a, b) => (num(v) ? path('d-q d-tr', arc(r, 0, 1)) + path(`d-q d-${q(v, a, b)}`, arc(r, 0, v / 100)) : path('d-un', arc(r, 0, 1)));
      $('proj-dial').innerHTML = `${svg('', `<circle class="bz" cx="500" cy="500" r="498"/><circle class="bz-in" cx="500" cy="500" r="470"/>${path('d-tr d-c40', arc(430, 0, 1))}${cy ? path('d-cy d-c40', arc(430, 0, Math.round(pct(cy.pct) / 2.5) / 40)) + path('d-t', `M${pol(398, pct(cy.elapsedPct) / 100)}L${pol(462, pct(cy.elapsedPct) / 100)}`) : ''}${ring(380, c?.coveragePct, 70, 45)}${ring(352, c?.ciFirstAttemptPct, 85, 65)}${path('d-wk0', Array.from({ length: n }, (_, i) => spoke(i, 138)).join(''))}${path('d-wk', wk.slice(0, -1).map((w, i) => spoke(i, (w.closed || 0) / peak * 138)).join(''))}${wk.length ? path('d-wk now', spoke(n - 1, (wk[n - 1].closed || 0) / peak * 138)) : ''}`)}<div class="core"><small>open</small><b>${t ? t.open : '—'}</b><span class="disp">${esc(p?.id || '')}</span></div>`;
      $('proj-dial').setAttribute('aria-label', p ? `${p.repo}: ${t ? `${t.open} open, ${t.closed7d} closed in 7 days` : 'not in Plane'}` : 'No project selected');
      const k = (v, a, b) => (num(v) ? `k-${q(v, a, b)}` : ''), line = (cls, l, v) => `<tr><th scope="row"><i class="${cls}"></i>${l}</th><td>${v}</td></tr>`, no = 'not measured';
      $('proj-leg').innerHTML = !p ? '' : line('k-cy', 'cycle', cy ? `${esc(cy.name)}: ${pct(cy.pct)}% done, ${pct(cy.elapsedPct)}% time, ${esc(cy.daysLeft)}d left` : 'none active')
        + line(k(c?.coveragePct, 70, 45), 'coverage, outer', num(c?.coveragePct) ? `${c.coveragePct}%, ${esc(c.coverageDetail)}` : no) + line(k(c?.ciFirstAttemptPct, 85, 65), 'ci 1st try, inner', num(c?.ciFirstAttemptPct) ? `${c.ciFirstAttemptPct}%, ${esc(c.ciDetail)} runs` : no)
        + line('k-ok', 'closed per week', t ? `peak ${peak}, now ${wk.length ? wk[wk.length - 1].closed || 0 : 0}, run ${f1(t.runratePerWeek)}` : 'not in Plane') + line('', 'complex, unused', c ? `${num(c.complexAbove) ? `${c.complexAbove} of ${c.complexEligible ?? '?'}` : no}, ${num(c.unusedCandidates) ? `${c.unusedCandidates}${c.unusedGraphStatus === 'qualified' ? '' : ' (unqualified graph)'}` : no}` : 'telemetry unlinked')
        + line('', 'regressions', num(c?.confirmedRegressions) ? `${c.confirmedRegressions} confirmed` : c ? 'survey incomplete' : no) + line('', 'deploy', p.deploy ? `${deploy(p.deploy)[0]}${p.deploy.deployed ? `, running ${esc(p.deploy.deployed)}` : ''}` : 'not deployed')
        + (p.codeHealth?.registered ? line('', 'trend', `<a href="/code-health?repo=${encodeURIComponent(p.repo)}">open code-health</a>`) : '');
    }

    function draw() {
      if (!s.data) return;
      const all = s.data.projects || [], pl = s.data.plane || {}, q = s.q.trim().toLowerCase(), sum = (f) => all.reduce((a, p) => a + (p.tickets?.[f] || 0), 0);
      if (!all.some((p) => p.id === s.sel)) s.sel = (all.find((p) => p.codeHealth?.measured) || all[0])?.id ?? null;
      const list = all.filter((p) => (s.filter !== 'open' || p.tickets?.open > 0) && (s.filter !== 'measured' || p.codeHealth?.measured) && (!q || `${p.id} ${p.name} ${p.repo}`.toLowerCase().includes(q)))
        .sort((a, b) => (s.sort === 'name' ? 0 : s.sort === 'runrate' ? (b.tickets?.runratePerWeek ?? -1) - (a.tickets?.runratePerWeek ?? -1) : (b.tickets?.open ?? -1) - (a.tickets?.open ?? -1)) || a.id.localeCompare(b.id));
      const act = document.activeElement?.classList?.contains('pid') ? document.activeElement.dataset.id : null;
      $('proj-rows').innerHTML = list.map(row).join('');
      if (act) [...$('proj-rows').querySelectorAll('.pid')].find((b) => b.dataset.id === act)?.focus();
      $('proj-cmd').textContent = `projects --show ${s.filter} --sort ${s.sort}`;
      $('proj-note').innerHTML = `${!all.length ? (pl.configured === false ? 'Plane is not configured. Set PLANE_BASE_URL and PLANE_API_KEY.' : 'No projects yet.') : !list.length ? 'No match for this filter.' : `${list.length} of ${all.length} repos, ${pl.totals?.open ?? sum('open')} open, ${pl.totals?.closed7d ?? sum('closed7d')} closed in 7d, ${all.filter((p) => p.codeHealth?.measured).length} with code health. A dot means not measured.`}${pl.error ? ` <span class="is-warn">Plane: ${esc(pl.error)}</span>` : pl.stale ? ' <span class="is-warn">Plane data is cached.</span>' : ''}`;
      document.querySelectorAll('[data-proj-filter]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.projFilter === s.filter));
      document.querySelectorAll('[data-proj-sort]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.projSort === s.sort));
      root.querySelectorAll('[data-col]').forEach((h) => h.classList.toggle('is-sorted', h.dataset.col === s.sort));
      dial(all.find((p) => p.id === s.sel));
    }
    async function load() {
      try { s.data = await getJson('/api/command/projects'); draw(); if (bus.tty) bus.tty.redraw(); }
      catch (err) { $('proj-note').textContent = `Project list unavailable (${err.message}). Next try in 5 minutes.`; }
    }
    const api = { state: s, select(id) { const p = (s.data?.projects || []).find((x) => x.id.toLowerCase() === id.toLowerCase()); if (!p) return false; s.sel = p.id; draw(); return true; }, sort(v) { s.sort = v; draw(); } };
    bus.ops = api;
    root.addEventListener('click', (e) => {
      const b = e.target.closest('button'), tr = e.target.closest('tr[data-id]');
      if (b?.dataset.projFilter) { s.filter = b.dataset.projFilter; draw(); } else if (b?.dataset.projSort) api.sort(b.dataset.projSort); else if (tr) api.select(tr.dataset.id);
    });
    $('proj-search').addEventListener('input', (e) => { s.q = e.target.value; draw(); });
    load();
    setInterval(load, 5 * MIN);
  }

  /* ---------- TTY-1: the same verbs as scripts/heimdall-query, plus the ones that drive the page */
  function initTty() {
    const out = $('tty-log'), input = $('tty-in');
    if (!out || !input) return;
    const log = ['status', 'alerts', 'events', 'drift'];
    let alerts = null, past = -1;
    const L = (t, c = '') => ({ t: t || ' ', c });
    const HELP = ['host <name|all>       pick a gauge', 'channel temp|cpu|ram|stack', 'last 6h|24h|7d|30d    set the window', 'events                state changes in the window', 'alerts, status, drift', 'open <ID>             put a project on the dial', 'sort open|runrate|name', 'flat                  flat scope', 'clear'];

    function print(entry) {
      if (entry[0] === '?') return [L(`heimdall> ${entry.slice(1)}`, 'cmd'), L(`unknown or incomplete: ${entry.slice(1)}. Type help`, 'c-red'), L()];
      const v = entry.split(/\s+/)[0], o = [L(`heimdall> ${entry}`, 'cmd')], sc = bus.scope;
      if (v === 'help') HELP.forEach((t) => o.push(L(t)));
      else if (v === 'status') document.querySelectorAll('#cmd-lamps .lamp:not(.master)').forEach((l) => o.push(L(pad(l.querySelector('b').textContent.toLowerCase(), 22) + l.querySelector('small').textContent, l.classList.contains('l-crit') ? 'is-crit' : l.classList.contains('l-warn') ? 'is-warn' : '')));
      else if (v === 'alerts') {
        if (alerts === null) o.push(L('waiting', 'muted')); else if (typeof alerts === 'string') o.push(L(alerts, 'c-red')); else if (!alerts.length) o.push(L('(no results)'));
        else { alerts.slice(0, 6).forEach((a) => { const crit = /^(error|crit)/i.test(a.severity || ''); o.push(L(`${pad(crit ? 'crit' : /^warn/i.test(a.severity || '') ? 'warn' : 'info', 6)}${pad(a.host || '-', 13)}${a.title || ''}`, crit ? 'is-crit' : /^warn/i.test(a.severity || '') ? 'is-warn' : '')); }); if (alerts.length > 6) o.push(L(`${alerts.length - 6} more on /alerts`, 'muted')); }
      } else if (v === 'events') {
        if (!sc?.state.data) o.push(L('waiting', 'muted'));
        else {
          const [a, b] = sc.win(), ev = (sc.state.data.hosts || []).flatMap((h) => sc.segsOf(h).filter((x) => ['stale', 'offline', 'sleeping'].includes(x.state) && x.to > a && x.from < b).map((x) => ({ ...x, h: h.label || h.hostname, now: b - x.to < 1000 }))).sort((x, y) => y.from - x.from);
          ev.slice(0, 7).forEach((e) => o.push(L(`${stamp(e.from).slice(5)}  ${pad(e.h, 13)}${pad(WORD[e.state], 9)}${e.now ? 'ongoing' : dur(e.to - e.from)}`, e.state === 'offline' ? 'is-crit' : e.state === 'stale' ? 'is-warn' : '')));
          if (!ev.length) o.push(L('(no results)')); if (ev.length > 7) o.push(L(`${ev.length - 7} older, narrow the window`, 'muted'));
        }
      } else if (v === 'drift') {
        const pr = bus.ops?.state.data?.projects;
        if (!pr) o.push(L('waiting', 'muted'));
        else { const d = pr.filter((p) => p.deploy?.state === 'drift').sort((a, b) => (b.deploy.behind || 0) - (a.deploy.behind || 0)); d.slice(0, 7).forEach((p) => o.push(L(`${pad(p.repo, 18)}${pad(p.deploy.deployed || '-', 10)}${p.deploy.behind ? `${p.deploy.behind} behind` : 'behind'}`, 'is-warn'))); if (!d.length) o.push(L('(no results)')); }
      } else o.push(L('ok'));
      o.push(L());
      return o;
    }
    let last = '';
    function redraw() {
      const html = log.flatMap(print).map((l) => `<div class="ln ${l.c}">${esc(l.t)}</div>`).join('');
      if (html === last) return;
      const low = out.scrollHeight - out.scrollTop - out.clientHeight < 24;
      out.innerHTML = last = html;
      if (low) out.scrollTop = out.scrollHeight;
    }
    async function loadAlerts() { try { alerts = await getJson('/api/alerts'); } catch (err) { alerts = `alerts unavailable (${err.message})`; } redraw(); }

    function run(raw) {
      const cmd = raw.trim(), [v, ...rest] = cmd.split(/\s+/), a = (rest[rest.length - 1] || ''), lo = a.toLowerCase(), sc = bus.scope;
      if (!v) return;
      if (v === 'clear') { log.length = 0; redraw(); return; }
      let ok = ['help', 'status', 'alerts', 'events', 'drift'].includes(v);
      const host = lo === 'all' ? 'all' : (sc?.state.data?.availableHosts || []).find((h) => [h.hostname, h.label].some((n) => String(n).toLowerCase() === lo))?.hostname, metric = { temp: 'temp_cpu_c', cpu: 'cpu_pct', ram: 'ram_used_pct', stack: 'stack' }[lo];
      if (v === 'host' && host) { ok = true; sc.host(host); } else if (v === 'channel' && metric) { ok = true; sc.metric(metric); } else if (v === 'last' && RANGE[lo]) { ok = true; sc.range(lo); } else if (v === 'open' && a) ok = !!bus.ops?.select(a); else if (v === 'sort' && ['open', 'runrate', 'name'].includes(lo)) { ok = true; bus.ops.sort(lo); } else if (v === 'flat') { ok = true; sc.flat(true); }
      log.push(ok ? cmd : `?${cmd}`);
      if (log.length > 12) log.shift();
      if (v === 'alerts') loadAlerts();
      redraw(); out.scrollTop = out.scrollHeight;
    }
    input.addEventListener('keydown', (e) => {
      const typed = log.map((x) => x.replace(/^\?/, ''));
      if (e.key === 'Enter') { run(input.value); input.value = ''; past = -1; }
      else if (e.key === 'ArrowUp' && typed.length) { e.preventDefault(); past = Math.min(typed.length - 1, past + 1); input.value = typed[typed.length - 1 - past]; }
      else if (e.key === 'ArrowDown') { e.preventDefault(); past = Math.max(-1, past - 1); input.value = past < 0 ? '' : typed[typed.length - 1 - past]; }
    });
    document.addEventListener('htmx:afterSwap', (e) => { if (e.target.id === 'cmd-lamps') redraw(); });
    bus.tty = { redraw };
    const seededAlerts = readSeed('alerts-seed');
    if (Array.isArray(seededAlerts)) { alerts = seededAlerts; redraw(); }
    else { redraw(); loadAlerts(); }
    setInterval(loadAlerts, 60000);
  }

  function boot() { startClock(); initTty(); initScope(); initOps(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
