/* Heimdall — Retro Command Deck Client (Hardware Telemetry + Project Cards) */
/* global AbortController */
'use strict';

(function () {
  const HOST_PALETTE = [
    '#ffb000', // Nostromo amber
    '#38e578', // CRT phosphor green
    '#4fd1c5', // Tactical cyan
    '#ff6b4a', // Warning coral
    '#d4a5ff', // Auxiliary violet
    '#f6e05e', // Signal yellow
  ];

  const METRIC_META = {
    temp_cpu_c: { label: 'CPU TEMP', unit: '°C', color: '#ffb000', min: 20, suggestedMax: 85 },
    cpu_pct: { label: 'CPU LOAD', unit: '%', color: '#38e578', min: 0, max: 100 },
    ram_used_pct: { label: 'MEMORY', unit: '%', color: '#4fd1c5', min: 0, max: 100 },
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtNum(v, decimals = 1) {
    return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(decimals) : '—';
  }

  function fmtUptime(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—';
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function fmtShortTime(ms) {
    if (!Number.isFinite(ms)) return '—';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0m';
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    if (hrs < 48) return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
    const days = Math.floor(hrs / 24);
    const remH = hrs % 24;
    return remH ? `${days}d ${remH}h` : `${days}d`;
  }

  // ── Live UTC/Local Clock in Command Banner ───────────────────────────────
  function startClock() {
    const el = document.getElementById('cmd-clock');
    if (!el) return;
    function tick() {
      const d = new Date();
      el.textContent = d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    }
    tick();
    setInterval(tick, 1000);
  }

  // ── Hardware Telemetry Console ───────────────────────────────────────────
  function initHardwareConsole() {
    const root = document.getElementById('hw-console');
    if (!root) return;

    const backdrop = document.getElementById('hw-backdrop');
    const hostsEl = document.getElementById('hw-hosts');
    const readoutsEl = document.getElementById('hw-readouts');
    const ribbonsEl = document.getElementById('hw-ribbons');
    const windowLabelEl = document.getElementById('hw-window-label');
    const statusEl = document.getElementById('hw-status-text');
    const resetZoomBtn = document.getElementById('hw-reset-zoom');
    const expandBtn = document.getElementById('hw-expand-btn');
    const stageEl = document.getElementById('hw-chart-stage');
    const canvas = document.getElementById('hw-chart-canvas');
    const zoomBox = document.getElementById('hw-zoom-box');

    const state = {
      host: 'all',
      metric: 'temp_cpu_c', // 'stack' (single host all metrics) or 'temp_cpu_c' | 'cpu_pct' | 'ram_used_pct'
      range: '24h',
      from: null,
      to: null,
      expanded: false,
      requestSeq: 0,
      abortCtrl: null,
      wheelTimer: null,
      lastData: null,
      chart: null,
      drag: null,
    };

    function chartTheme() {
      const isLight = document.documentElement.getAttribute('data-theme') === 'light';
      return {
        grid: isLight ? 'rgba(130, 120, 95, 0.22)' : 'rgba(56, 229, 120, 0.10)',
        tick: isLight ? '#566359' : '#869e8d',
        legend: isLight ? '#1d241f' : '#d7e5d9',
        tooltipBg: isLight ? '#faf8f2' : '#0b110d',
        tooltipBorder: isLight ? '#b56e00' : '#ffb000',
      };
    }

    async function fetchTelemetry() {
      if (state.abortCtrl) state.abortCtrl.abort();
      const ctrl = new AbortController();
      state.abortCtrl = ctrl;
      const seq = ++state.requestSeq;
      if (statusEl) statusEl.textContent = 'SYNCING TELEMETRY…';
      try {
        const params = new URLSearchParams({
          host: state.host,
          range: state.range,
          points: state.expanded ? '480' : '260',
        });
        if (state.from != null && state.to != null) {
          params.set('from', String(Math.round(state.from)));
          params.set('to', String(Math.round(state.to)));
        }
        const res = await fetch(`/api/telemetry/history?${params.toString()}`, {
          cache: 'no-store',
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== state.requestSeq) return;
        state.lastData = data;
        renderAll(data);
        if (statusEl) {
          const totalPts = (data.hosts || []).reduce((acc, h) =>
            acc + (h.series?.cpu_pct?.length || 0) + (h.series?.temp_cpu_c?.length || 0), 0);
          statusEl.textContent = `LOCKED · ${data.hosts.length} HOST${data.hosts.length === 1 ? '' : 'S'} · ${totalPts} SAMPLES`;
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (seq !== state.requestSeq) return;
        if (statusEl) statusEl.textContent = `TELEMETRY LINK ERROR (${err.message})`;
      } finally {
        if (state.abortCtrl === ctrl) state.abortCtrl = null;
      }
    }

    function renderHostPills(data) {
      if (!hostsEl) return;
      const available = data.availableHosts || [];
      const pills = [
        `<button type="button" class="hw-host-pill ${state.host === 'all' ? 'is-active' : ''}" data-host="all">
          <span class="hw-led is-online"></span>
          <strong>ALL HOSTS</strong>
          <span class="hw-pill-stat">(${available.length})</span>
        </button>`,
      ];
      for (const h of available) {
        const temp = h.temp_cpu_c != null ? `${fmtNum(h.temp_cpu_c, 0)}°C` : '';
        const cpu = h.cpu_pct != null ? `${fmtNum(h.cpu_pct, 0)}%` : '';
        const stat = [temp, cpu].filter(Boolean).join(' · ');
        pills.push(`<button type="button" class="hw-host-pill ${state.host === h.hostname ? 'is-active' : ''}" data-host="${esc(h.hostname)}">
          <span class="hw-led is-${esc(h.state || 'stale')}"></span>
          <strong>${esc(h.label || h.hostname)}</strong>
          ${stat ? `<span class="hw-pill-stat">${esc(stat)}</span>` : ''}
        </button>`);
      }
      hostsEl.innerHTML = pills.join('');
    }

    function renderReadouts(data) {
      if (!readoutsEl) return;
      const hosts = data.hosts || [];
      if (!hosts.length) {
        readoutsEl.innerHTML = '<div class="hw-readout"><span class="hw-readout-label">TELEMETRY</span><span class="hw-readout-val">NO DATA</span></div>';
        return;
      }

      if (hosts.length === 1) {
        const h = hosts[0];
        const l = h.latest || {};
        const a = h.availability || {};
        const ramSub = (l.ram_used_mb != null && l.ram_total_mb != null)
          ? `${Math.round(l.ram_used_mb)} / ${Math.round(l.ram_total_mb)} MB`
          : 'RAM USAGE';
        readoutsEl.innerHTML = [
          readoutTile('STATUS', String(h.state || 'unknown').toUpperCase(), `UPTIME ${fmtUptime(l.uptime_s)}`, h.state === 'online' ? 'is-ok' : (h.state === 'offline' ? 'is-crit' : 'is-warn')),
          readoutTile('AVAILABILITY', a.uptimePct != null ? `${a.uptimePct}%` : '—', `${a.outageCount || 0} OUTAGES IN WINDOW`, a.outageCount > 0 ? 'is-warn' : 'is-ok'),
          readoutTile('TEMPERATURE', l.temp_cpu_c != null ? `${fmtNum(l.temp_cpu_c, 1)} °C` : '—', 'CPU THERMAL SENSOR', l.temp_cpu_c >= 75 ? 'is-crit' : (l.temp_cpu_c >= 65 ? 'is-warn' : '')),
          readoutTile('CPU LOAD', l.cpu_pct != null ? `${fmtNum(l.cpu_pct, 1)} %` : '—', 'PROCESSOR UTILIZATION', l.cpu_pct >= 90 ? 'is-crit' : (l.cpu_pct >= 75 ? 'is-warn' : '')),
          readoutTile('MEMORY', l.ram_used_pct != null ? `${fmtNum(l.ram_used_pct, 1)} %` : '—', ramSub, l.ram_used_pct >= 90 ? 'is-crit' : (l.ram_used_pct >= 80 ? 'is-warn' : '')),
        ].join('');
      } else {
        const online = hosts.filter((h) => h.state === 'online').length;
        const offline = hosts.filter((h) => h.state === 'offline').length;
        const temps = hosts.map((h) => h.latest?.temp_cpu_c).filter((v) => typeof v === 'number');
        const cpus = hosts.map((h) => h.latest?.cpu_pct).filter((v) => typeof v === 'number');
        const rams = hosts.map((h) => h.latest?.ram_used_pct).filter((v) => typeof v === 'number');
        const outages = hosts.reduce((s, h) => s + (h.availability?.outageCount || 0), 0);
        const maxTemp = temps.length ? Math.max(...temps) : null;
        const avgCpu = cpus.length ? cpus.reduce((a, b) => a + b, 0) / cpus.length : null;
        const avgRam = rams.length ? rams.reduce((a, b) => a + b, 0) / rams.length : null;
        readoutsEl.innerHTML = [
          readoutTile('FLEET LINK', `${online}/${hosts.length} ONLINE`, offline > 0 ? `${offline} OFFLINE` : 'ALL NOMINAL', offline > 0 ? 'is-crit' : 'is-ok'),
          readoutTile('WINDOW OUTAGES', String(outages), `${data.window?.range?.toUpperCase() || 'CUSTOM'} SPAN`, outages > 0 ? 'is-warn' : 'is-ok'),
          readoutTile('PEAK TEMP', maxTemp != null ? `${fmtNum(maxTemp, 1)} °C` : '—', 'HOTTEST NODE', maxTemp >= 75 ? 'is-crit' : (maxTemp >= 65 ? 'is-warn' : '')),
          readoutTile('AVG CPU', avgCpu != null ? `${fmtNum(avgCpu, 1)} %` : '—', 'ACROSS ACTIVE HOSTS', ''),
          readoutTile('AVG MEMORY', avgRam != null ? `${fmtNum(avgRam, 1)} %` : '—', 'ACROSS ACTIVE HOSTS', ''),
        ].join('');
      }
    }

    function readoutTile(label, val, sub, cls) {
      return `<div class="hw-readout">
        <span class="hw-readout-label">${esc(label)}</span>
        <span class="hw-readout-val ${esc(cls || '')}">${esc(val)}</span>
        <span class="hw-readout-sub">${esc(sub)}</span>
      </div>`;
    }

    function renderRibbons(data) {
      if (!ribbonsEl) return;
      const hosts = data.hosts || [];
      const win = data.window || {};
      const spanMs = Math.max(1, (win.to || 1) - (win.from || 0));

      const rows = hosts.map((h) => {
        const segs = (h.availability?.segments || []).map((seg) => {
          const pct = Math.max(0, ((seg.to - seg.from) / spanMs) * 100);
          const title = `${h.label || h.hostname}: ${seg.state.toUpperCase()} (${fmtShortTime(seg.from)} → ${fmtShortTime(seg.to)}, ${fmtDuration(seg.durationMs)})`;
          return `<span class="hw-ribbon-seg is-${esc(seg.state)}" style="width:${pct.toFixed(4)}%" title="${esc(title)}"></span>`;
        }).join('');
        const pctLabel = h.availability?.uptimePct != null ? `${h.availability.uptimePct}%` : '—';
        return `<div class="hw-ribbon-row">
          <span class="hw-ribbon-host" title="${esc(h.hostname)}">${esc(h.label || h.hostname)}</span>
          <div class="hw-ribbon-track" role="img" aria-label="${esc(h.hostname)} availability ${esc(pctLabel)}">${segs}</div>
          <span class="hw-ribbon-pct">${esc(pctLabel)}</span>
        </div>`;
      }).join('');

      ribbonsEl.innerHTML = `<div class="hw-ribbons-head">
          <span>ONLINE / OFFLINE AVAILABILITY TIMELINE</span>
          <span class="hw-ribbon-legend">
            <span><i class="hw-swatch is-online"></i>ONLINE</span>
            <span><i class="hw-swatch is-stale"></i>STALE</span>
            <span><i class="hw-swatch is-offline"></i>OFFLINE</span>
            <span><i class="hw-swatch is-sleeping"></i>SLEEP</span>
            <span><i class="hw-swatch is-nodata"></i>NO DATA</span>
          </span>
        </div>
        ${rows || '<div class="hw-ribbon-row"><span class="hw-ribbon-host">No hosts</span></div>'}`;
    }

    function toChartPoints(series, win) {
      const pts = [];
      const isHourly = win?.resolution === 'hourly';
      const gapBreakMs = isHourly ? 2.5 * 3600 * 1000 : 12 * 60 * 1000;
      let prevX = null;
      for (const p of series || []) {
        const x = Date.parse(p.x);
        if (!Number.isFinite(x)) continue;
        if (prevX !== null && x - prevX > gapBreakMs) {
          pts.push({ x: prevX + 1000, y: null });
        }
        pts.push({ x, y: p.y });
        prevX = x;
      }
      return pts;
    }

    function renderChart(data) {
      if (!canvas || typeof window.Chart === 'undefined') return;
      const hosts = data.hosts || [];
      const win = data.window || {};
      const theme = chartTheme();
      const datasets = [];
      let scales;

      // Single-host stacked mode shows Temp + CPU + RAM together on dual Y-axes
      if (state.metric === 'stack' && hosts.length === 1) {
        const h = hosts[0];
        datasets.push(
          {
            label: `${h.label} · Temp (°C)`,
            data: toChartPoints(h.series?.temp_cpu_c, win),
            borderColor: '#ffb000',
            backgroundColor: 'rgba(255, 176, 0, 0.10)',
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.2,
            spanGaps: false,
            yAxisID: 'yTemp',
          },
          {
            label: `${h.label} · CPU (%)`,
            data: toChartPoints(h.series?.cpu_pct, win),
            borderColor: '#38e578',
            backgroundColor: 'rgba(56, 229, 120, 0.08)',
            borderWidth: 1.8,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.2,
            spanGaps: false,
            yAxisID: 'yPct',
          },
          {
            label: `${h.label} · RAM (%)`,
            data: toChartPoints(h.series?.ram_used_pct, win),
            borderColor: '#4fd1c5',
            backgroundColor: 'rgba(79, 209, 197, 0.08)',
            borderWidth: 1.8,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.2,
            spanGaps: false,
            yAxisID: 'yPct',
          },
        );
        scales = {
          x: {
            type: 'time',
            min: win.from,
            max: win.to,
            ticks: { color: theme.tick, maxTicksLimit: 9, font: { family: 'monospace', size: 11 } },
            grid: { color: theme.grid },
          },
          yPct: {
            position: 'left',
            min: 0,
            max: 100,
            ticks: { color: '#38e578', font: { family: 'monospace', size: 11 }, callback: (v) => `${v}%` },
            grid: { color: theme.grid },
          },
          yTemp: {
            position: 'right',
            suggestedMin: 25,
            suggestedMax: 85,
            ticks: { color: '#ffb000', font: { family: 'monospace', size: 11 }, callback: (v) => `${v}°C` },
            grid: { drawOnChartArea: false },
          },
        };
      } else {
        const metricKey = METRIC_META[state.metric] ? state.metric : 'temp_cpu_c';
        const meta = METRIC_META[metricKey];
        hosts.forEach((h, idx) => {
          const color = HOST_PALETTE[idx % HOST_PALETTE.length];
          datasets.push({
            label: `${h.label || h.hostname} (${meta.unit})`,
            data: toChartPoints(h.series?.[metricKey], win),
            borderColor: color,
            backgroundColor: color + '1a',
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.18,
            spanGaps: false,
            fill: hosts.length === 1,
          });
        });
        scales = {
          x: {
            type: 'time',
            min: win.from,
            max: win.to,
            ticks: { color: theme.tick, maxTicksLimit: 9, font: { family: 'monospace', size: 11 } },
            grid: { color: theme.grid },
          },
          y: {
            min: meta.min,
            max: meta.max,
            suggestedMax: meta.suggestedMax,
            ticks: {
              color: theme.tick,
              font: { family: 'monospace', size: 11 },
              callback: (v) => `${v}${meta.unit}`,
            },
            grid: { color: theme.grid },
          },
        };
      }

      if (state.chart) state.chart.destroy();
      state.chart = new window.Chart(canvas.getContext('2d'), {
        type: 'line',
        data: { datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          interaction: { mode: 'nearest', axis: 'x', intersect: false },
          scales,
          plugins: {
            legend: {
              position: 'top',
              align: 'start',
              labels: {
                color: theme.legend,
                boxWidth: 14,
                boxHeight: 2,
                font: { family: 'monospace', size: 11 },
              },
            },
            tooltip: {
              backgroundColor: theme.tooltipBg,
              borderColor: theme.tooltipBorder,
              borderWidth: 1,
              titleColor: '#ffb000',
              bodyColor: theme.legend,
              titleFont: { family: 'monospace', size: 11 },
              bodyFont: { family: 'monospace', size: 11 },
            },
          },
        },
      });
    }

    function renderAll(data) {
      renderHostPills(data);
      renderReadouts(data);
      renderRibbons(data);
      renderChart(data);
      if (windowLabelEl && data.window) {
        windowLabelEl.textContent = `${fmtShortTime(data.window.from)} → ${fmtShortTime(data.window.to)}`;
      }
      if (resetZoomBtn) {
        resetZoomBtn.disabled = !(state.from != null && state.to != null);
      }
      // Update metric buttons active state
      root.querySelectorAll('[data-metric]').forEach((btn) => {
        btn.classList.toggle('is-active', btn.getAttribute('data-metric') === state.metric);
      });
      root.querySelectorAll('[data-range]').forEach((btn) => {
        btn.classList.toggle('is-active', !state.from && btn.getAttribute('data-range') === state.range);
      });
    }

    function resetZoom() {
      if (state.from == null && state.to == null) return;
      state.from = null;
      state.to = null;
      fetchTelemetry();
    }

    function toggleExpand(force) {
      state.expanded = typeof force === 'boolean' ? force : !state.expanded;
      root.classList.toggle('is-expanded', state.expanded);
      if (backdrop) backdrop.classList.toggle('is-open', state.expanded);
      if (expandBtn) expandBtn.textContent = state.expanded ? '✕ CLOSE [ESC]' : '⤢ EXPAND [F]';
      const hintEl = document.getElementById('hw-shortcut-hint');
      if (hintEl) {
        hintEl.textContent = state.expanded
          ? 'DRAG ON GRAPH TO ZOOM · SCROLL TO ZOOM · DOUBLE-CLICK OR [R] RESET · [ESC] CLOSE'
          : 'DRAG ON GRAPH TO ZOOM · SCROLL TO ZOOM · DOUBLE-CLICK OR [R] RESET · [F] EXPAND';
      }
      document.body.style.overflow = state.expanded ? 'hidden' : '';
      fetchTelemetry();
    }

    // Event delegation for host pills, metric buttons, range buttons
    root.addEventListener('click', (e) => {
      const hostBtn = e.target.closest('[data-host]');
      if (hostBtn) {
        const nextHost = hostBtn.getAttribute('data-host');
        state.host = nextHost;
        // Switching to a single host defaults to 'stack' (all 3 metrics together!)
        if (nextHost !== 'all' && state.metric !== 'stack') {
          state.metric = 'stack';
        } else if (nextHost === 'all' && state.metric === 'stack') {
          state.metric = 'temp_cpu_c';
        }
        fetchTelemetry();
        return;
      }

      const metricBtn = e.target.closest('[data-metric]');
      if (metricBtn) {
        const nextMetric = metricBtn.getAttribute('data-metric');
        const switchingHost = nextMetric === 'stack' && state.host === 'all';
        if (switchingHost) {
          const firstHost = state.lastData?.availableHosts?.[0]?.hostname;
          if (firstHost) state.host = firstHost;
        }
        state.metric = nextMetric;
        if (state.lastData && !switchingHost) renderAll(state.lastData);
        fetchTelemetry();
        return;
      }

      const rangeBtn = e.target.closest('[data-range]');
      if (rangeBtn) {
        state.range = rangeBtn.getAttribute('data-range');
        state.from = null;
        state.to = null;
        fetchTelemetry();
      }
    });

    if (resetZoomBtn) resetZoomBtn.addEventListener('click', resetZoom);
    if (expandBtn) expandBtn.addEventListener('click', () => toggleExpand());
    if (backdrop) backdrop.addEventListener('click', () => toggleExpand(false));

    // Drag-to-zoom on chart stage
    if (stageEl && zoomBox) {
      stageEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || !state.chart) return;
        const rect = stageEl.getBoundingClientRect();
        const x = e.clientX - rect.left;
        state.drag = { startX: x, curX: x, rect };
        zoomBox.style.left = `${x}px`;
        zoomBox.style.width = '0px';
        zoomBox.classList.add('is-visible');
      });

      window.addEventListener('mousemove', (e) => {
        if (!state.drag) return;
        const x = Math.max(0, Math.min(state.drag.rect.width, e.clientX - state.drag.rect.left));
        state.drag.curX = x;
        const left = Math.min(state.drag.startX, x);
        const width = Math.abs(x - state.drag.startX);
        zoomBox.style.left = `${left}px`;
        zoomBox.style.width = `${width}px`;
      });

      window.addEventListener('mouseup', () => {
        if (!state.drag) return;
        const { startX, curX } = state.drag;
        state.drag = null;
        zoomBox.classList.remove('is-visible');
        if (Math.abs(curX - startX) < 16 || !state.chart) return;

        const xScale = state.chart.scales.x;
        if (!xScale) return;
        const canvasRect = canvas.getBoundingClientRect();
        const stageRect = stageEl.getBoundingClientRect();
        const offsetX = canvasRect.left - stageRect.left;
        const t1 = xScale.getValueForPixel(Math.min(startX, curX) - offsetX);
        const t2 = xScale.getValueForPixel(Math.max(startX, curX) - offsetX);
        if (Number.isFinite(t1) && Number.isFinite(t2) && t2 - t1 >= 5 * 60 * 1000) {
          state.from = t1;
          state.to = t2;
          fetchTelemetry();
        }
      });

      stageEl.addEventListener('dblclick', resetZoom);

      // Wheel zoom centered on cursor timestamp (compounds across rapid ticks)
      stageEl.addEventListener('wheel', (e) => {
        if (!state.chart || !state.lastData?.window) return;
        e.preventDefault();
        const curFrom = state.from != null ? state.from : state.lastData.window.from;
        const curTo = state.to != null ? state.to : state.lastData.window.to;
        const span = Math.max(5 * 60 * 1000, curTo - curFrom);
        const factor = e.deltaY < 0 ? 0.72 : 1.38;
        const nextSpan = Math.max(5 * 60 * 1000, Math.min(90 * 24 * 3600 * 1000, span * factor));
        const rect = canvas.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
        const anchor = curFrom + span * ratio;
        state.from = anchor - nextSpan * ratio;
        state.to = anchor + nextSpan * (1 - ratio);
        clearTimeout(state.wheelTimer);
        state.wheelTimer = setTimeout(fetchTelemetry, 90);
      }, { passive: false });
    }

    // Re-render Chart.js colors immediately when theme is toggled
    document.addEventListener('click', (e) => {
      if (e.target.closest && e.target.closest('.theme-toggle') && state.lastData) {
        setTimeout(() => renderChart(state.lastData), 0);
      }
    });

    // Keyboard shortcuts: F = expand, R = reset zoom, Esc = close expand
    document.addEventListener('keydown', (e) => {
      if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (e.key === 'Escape' && state.expanded) toggleExpand(false);
      else if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey) toggleExpand();
      else if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey) resetZoom();
    });

    fetchTelemetry();
    setInterval(() => {
      if (!state.drag && !state.from) fetchTelemetry();
    }, 60000);
  }

  // ── Project Operations Grid ──────────────────────────────────────────────
  function initProjectDeck() {
    const gridEl = document.getElementById('proj-grid');
    const summaryEl = document.getElementById('proj-summary-pills');
    const searchEl = document.getElementById('proj-search');
    const sortEl = document.getElementById('proj-sort');
    const deckEl = document.getElementById('proj-deck');
    if (!gridEl || !deckEl) return;

    const state = {
      filter: 'all', // 'all' | 'open' | 'code-health'
      sort: 'open',  // 'open' | 'runrate' | 'name'
      query: '',
      data: null,
    };

    function renderSparkline(weekly) {
      const weeks = Array.isArray(weekly) && weekly.length ? weekly : [];
      if (!weeks.length) return '';
      const max = Math.max(1, ...weeks.map((w) => w.closed || 0));
      const W = 128;
      const H = 28;
      const gap = 3;
      const bw = (W - gap * (weeks.length - 1)) / weeks.length;
      const bars = weeks.map((w, i) => {
        const val = w.closed || 0;
        const h = val > 0 ? Math.max(3, (val / max) * (H - 2)) : 2;
        const x = i * (bw + gap);
        const y = H - h;
        const dateStr = w.weekStart ? new Date(w.weekStart).toISOString().slice(0, 10) : '';
        return `<rect class="proj-spark-bar ${val === 0 ? 'is-zero' : ''}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}"><title>Week ${esc(dateStr)}: ${val} closed</title></rect>`;
      }).join('');
      return `<svg class="proj-spark-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="8-week closed tickets">${bars}</svg>`;
    }

    function renderCodeHealthBlock(ch) {
      if (!ch || !ch.measured) {
        const label = ch?.registered ? `STATUS: ${String(ch.collectionStatus || 'NOT COLLECTED').toUpperCase()}` : 'NO COLLECTOR REGISTERED';
        return `<div class="proj-ch-empty"><span>CODE HEALTH // NOT MEASURED</span><span>${esc(label)}</span></div>`;
      }
      const covCls = ch.coveragePct == null ? '' : (ch.coveragePct >= 70 ? 'is-ok' : (ch.coveragePct >= 45 ? 'is-warn' : 'is-crit'));
      const ciCls = ch.ciFirstAttemptPct == null ? '' : (ch.ciFirstAttemptPct >= 85 ? 'is-ok' : (ch.ciFirstAttemptPct >= 65 ? 'is-warn' : 'is-crit'));
      const cpxCls = ch.complexAbove == null ? '' : (ch.complexAbove === 0 ? 'is-ok' : 'is-warn');
      const regCls = ch.confirmedRegressions == null ? '' : (ch.confirmedRegressions === 0 ? 'is-ok' : 'is-crit');
      return `<div class="proj-ch-grid">
        <div class="proj-ch-cell"><span>COVERAGE</span><strong class="${covCls}">${ch.coveragePct != null ? `${ch.coveragePct}%` : '—'}</strong></div>
        <div class="proj-ch-cell"><span>CI 1ST-TRY</span><strong class="${ciCls}">${ch.ciFirstAttemptPct != null ? `${ch.ciFirstAttemptPct}%` : '—'}</strong></div>
        <div class="proj-ch-cell"><span>COMPLEX</span><strong class="${cpxCls}">${ch.complexAbove != null ? `${ch.complexAbove}` : '—'}</strong></div>
        <div class="proj-ch-cell"><span>UNUSED / REG</span><strong class="${regCls}">${ch.unusedCandidates ?? '—'} / ${ch.confirmedRegressions ?? '—'}</strong></div>
      </div>`;
    }

    function renderCard(p) {
      const tk = p.tickets;
      const ch = p.codeHealth;
      const deployBadge = p.deploy
        ? (p.deploy.state === 'drift'
          ? `<span class="status-badge is-warn">▲ ${p.deploy.behind ? `${p.deploy.behind} BEHIND` : 'DRIFT'}</span>`
          : (p.deploy.state === 'up-to-date'
            ? '<span class="status-badge is-ok">● SYNCED</span>'
            : (p.deploy.state === 'ahead' ? '<span class="status-badge is-info">▲ AHEAD</span>' : '')))
        : '';

      const ticketHtml = tk
        ? `<div>
            <div class="proj-section-label"><span>PLANE TICKETS &amp; RUNRATE</span><span>${tk.truncated ? '≥ ' : ''}${tk.total} TOTAL</span></div>
            <div class="proj-ticket-kpis">
              <div class="proj-kpi"><span class="proj-kpi-v is-amber">${tk.open}</span><span class="proj-kpi-l">OPEN</span></div>
              <div class="proj-kpi"><span class="proj-kpi-v is-cyan">${tk.inProgress}</span><span class="proj-kpi-l">ACTIVE</span></div>
              <div class="proj-kpi"><span class="proj-kpi-v is-green">${fmtNum(tk.runratePerWeek, 1)}/w</span><span class="proj-kpi-l">RUNRATE</span></div>
              <div class="proj-kpi"><span class="proj-kpi-v">${tk.pctDone}%</span><span class="proj-kpi-l">DONE</span></div>
            </div>
            <div class="proj-runrate-row">
              ${renderSparkline(tk.weekly)}
              <div class="proj-runrate-meta">7D: ${tk.closed7d} · 30D: ${tk.closed30d}</div>
            </div>
            ${tk.activeCycle ? `<div class="proj-cycle">
              <div class="proj-section-label"><span>CYCLE: ${esc(tk.activeCycle.name)}</span><span>${tk.activeCycle.pct}% · ${tk.activeCycle.daysLeft}D LEFT</span></div>
              <div class="proj-cycle-track">
                <span class="proj-cycle-fill" style="width:${Math.min(100, Math.max(0, tk.activeCycle.pct))}%"></span>
                <span class="proj-cycle-tick" style="left:${Math.min(100, Math.max(0, tk.activeCycle.elapsedPct))}%" title="Elapsed ${tk.activeCycle.elapsedPct}%"></span>
              </div>
            </div>` : ''}
          </div>`
        : `<div class="proj-ch-empty"><span>PLANE TICKETS</span><span>NOT LINKED</span></div>`;

      return `<article class="proj-card ${ch?.measured ? 'has-code-health' : ''}">
        <div class="proj-card-head">
          <div class="proj-id-wrap">
            <span class="proj-id">${esc(p.id)}</span>
            <div>
              <div class="proj-name" title="${esc(p.name)}">${esc(p.name)}</div>
              <div class="proj-repo">${esc(p.repo)}</div>
            </div>
          </div>
          ${deployBadge}
        </div>
        ${ticketHtml}
        <div>
          <div class="proj-section-label"><span>CODE QUALITY</span><span>${ch?.measured ? 'OBJECTIVE' : '—'}</span></div>
          ${renderCodeHealthBlock(ch)}
        </div>
        <div class="proj-card-foot">
          <a href="/tickets">PLANE BOARD →</a>
          ${ch?.registered ? `<a href="/code-health?repo=${encodeURIComponent(p.repo)}">CODE HEALTH →</a>` : '<span>NO CI PRODUCER</span>'}
        </div>
      </article>`;
    }

    function render() {
      if (!state.data) return;
      const all = state.data.projects || [];
      const plane = state.data.plane || {};

      if (summaryEl) {
        const openTotal = plane.totals?.open ?? all.reduce((s, p) => s + (p.tickets?.open || 0), 0);
        const closed7d = plane.totals?.closed7d ?? all.reduce((s, p) => s + (p.tickets?.closed7d || 0), 0);
        const measuredCount = all.filter((p) => p.codeHealth?.measured).length;
        const planeBadge = plane.error
          ? `<span class="proj-summary-pill is-warn">▲ PLANE: ${esc(plane.error)}</span>`
          : (plane.stale ? '<span class="proj-summary-pill is-warn">PLANE CACHED</span>'
            : (!plane.configured ? '<span class="proj-summary-pill is-stale">PLANE UNCONFIGURED</span>' : ''));
        summaryEl.innerHTML = [
          `<span class="proj-summary-pill"><strong>${all.length}</strong> REPOS</span>`,
          `<span class="proj-summary-pill"><strong>${openTotal}</strong> OPEN</span>`,
          `<span class="proj-summary-pill"><strong>${closed7d}</strong> CLOSED 7D</span>`,
          `<span class="proj-summary-pill"><strong>${measuredCount}</strong> CODE HEALTH</span>`,
          planeBadge,
        ].join('');
      }

      const q = state.query.trim().toLowerCase();
      let list = all.filter((p) => {
        if (state.filter === 'open' && !(p.tickets && p.tickets.open > 0)) return false;
        if (state.filter === 'code-health' && !p.codeHealth?.measured) return false;
        if (q) {
          const hay = `${p.id} ${p.name} ${p.repo}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      list = list.slice().sort((a, b) => {
        if (state.sort === 'runrate') {
          return (b.tickets?.runratePerWeek ?? -1) - (a.tickets?.runratePerWeek ?? -1) || a.id.localeCompare(b.id);
        }
        if (state.sort === 'name') {
          return a.name.localeCompare(b.name);
        }
        return (b.tickets?.open ?? -1) - (a.tickets?.open ?? -1) || a.id.localeCompare(b.id);
      });

      if (!list.length) {
        const msg = !plane.configured && all.length === 0
          ? 'Plane is not configured (set PLANE_BASE_URL & PLANE_API_KEY) and no code-health snapshots are stored yet.'
          : 'No projects match the active filter.';
        gridEl.innerHTML = `<div class="card col-full"><div class="empty">${esc(msg)}</div></div>`;
        return;
      }

      gridEl.innerHTML = list.map(renderCard).join('');
    }

    async function fetchProjects() {
      try {
        const res = await fetch('/api/command/projects', { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        state.data = await res.json();
        render();
      } catch (err) {
        gridEl.innerHTML = `<div class="card col-full"><div class="empty">Unable to load project operations (${esc(err.message)}).</div></div>`;
      }
    }

    deckEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-proj-filter]');
      if (!btn) return;
      state.filter = btn.getAttribute('data-proj-filter');
      deckEl.querySelectorAll('[data-proj-filter]').forEach((b) => {
        b.classList.toggle('is-active', b.getAttribute('data-proj-filter') === state.filter);
      });
      render();
    });

    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        state.query = e.target.value || '';
        render();
      });
    }
    if (sortEl) {
      sortEl.addEventListener('change', (e) => {
        state.sort = e.target.value || 'open';
        render();
      });
    }

    fetchProjects();
    setInterval(fetchProjects, 5 * 60 * 1000);
  }

  function boot() {
    startClock();
    initHardwareConsole();
    initProjectDeck();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
