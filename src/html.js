'use strict';

/**
 * HTML escaping utility — used for ALL dynamic content in templates.
 * Prevents stored XSS from task output, event details, or any data
 * that may contain HTML-significant characters.
 */
function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatAge(isoTimestamp) {
  if (!isoTimestamp) return 'never';
  const diff = Date.now() - new Date(isoTimestamp).getTime();
  if (diff < 0) return 'just now';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h ago`;
}

function formatAgeWithTimestamp(isoTimestamp) {
  if (!isoTimestamp) return 'never';
  return `<time datetime="${esc(isoTimestamp)}" title="${esc(isoTimestamp)}">${esc(formatAge(isoTimestamp))}</time>`;
}

function formatUptime(seconds) {
  if (!seconds || seconds <= 0) return '0s';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function humanizeTaskName(taskNameOrNamespace) {
  const slug = String(taskNameOrNamespace).replace(/^tasks\//, '');
  // Strip the date(-time) prefix: `YYYYMMDD-HHmmss-` (date-time-slug) or a bare
  // `YYYYMMDD-` (date-slug, e.g. tasks/20260530-e2e77) so the date never leaks into the label.
  const name = slug.replace(/^\d{8}-\d{6}-/, '').replace(/^\d{8}-/, '');
  if (!name) return slug;
  return name.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

const M5_VERDICT_BADGE = {
  viable: { cls: 'm5-badge-viable', label: 'viable' },
  marginal: { cls: 'm5-badge-marginal', label: 'marginal' },
  not_viable: { cls: 'm5-badge-notviable', label: 'not viable' },
  unknown: { cls: 'm5-badge-unknown', label: 'unknown' },
};

function m5StatusCard(metrics) {
  if (!metrics || metrics.inference_healthy == null) {
    return '<h3>M5 Status</h3><div class="proc-empty">No data yet — collector has not polled the gateway.</div>';
  }
  const healthy = metrics.inference_healthy === 1;
  const dot = healthy
    ? '<span class="status-dot online">●</span>'
    : '<span class="status-dot offline">●</span>';
  const statusLabel = healthy ? 'Online' : 'Down';
  const lastAge = metrics.lastCollected ? formatAge(metrics.lastCollected) : 'never';
  const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(0)}%`);
  const num = (v, suffix = '') => (v == null ? '—' : `${v}${suffix}`);
  return `
    <h3>M5 Status</h3>
    <div class="metric-row"><span class="metric-label">Gateway</span> <span class="metric-value">${dot} ${statusLabel}</span></div>
    <div class="metric-row"><span class="metric-label">Probe latency</span> <span class="metric-value">${num(metrics.inference_latency_ms, 'ms')}</span></div>
    <div class="metric-row"><span class="metric-label">Tracked pairs</span> <span class="metric-value">${num(metrics.inference_ledger_pairs)}</span></div>
    <div class="metric-row"><span class="metric-label">Recent pass rate</span> <span class="metric-value" title="Verified outcomes only — unverified delegations (no deterministic verifier) are excluded, not counted as failures.">${pct(metrics.inference_recent_pass_rate)}${metrics.inference_recent_unverified_count ? ` <span class="metric-note">(+${esc(String(metrics.inference_recent_unverified_count))} unverified)</span>` : ''}</span></div>
    <div class="metric-row"><span class="metric-label">Throughput</span> <span class="metric-value">${num(metrics.inference_avg_tok_per_sec, ' tok/s')}</span></div>
    <div class="metric-row"><span class="metric-label">Checked</span> <span class="metric-value">${esc(lastAge)}</span></div>
  `;
}

// matrix: { taskTypes, models, cells } from m5.ledgerToMatrix(); error: optional string.
function m5CapabilityMapCard(matrix, error) {
  if (error) {
    return `<h3>Capability Map</h3>
      <div class="m5-note">Ledger unavailable — ${esc(error)}. The gateway may be offline or unreachable from Heimdall's host.</div>`;
  }
  if (!matrix || !matrix.taskTypes || matrix.taskTypes.length === 0) {
    return `<h3>Capability Map</h3>
      <div class="m5-note">No ledger rows yet — the M5 has not recorded any (task_type × model) verdicts.</div>`;
  }

  const headerCols = matrix.models
    .map((m) => `<th class="m5-col-model">${esc(m)}</th>`)
    .join('');

  const bodyRows = matrix.taskTypes.map((tt) => {
    const cellsHtml = matrix.models.map((model) => {
      const c = matrix.cells[tt] && matrix.cells[tt][model];
      if (!c) return '<td class="m5-cell"><span class="m5-badge m5-badge-unknown">—</span></td>';
      const badge = M5_VERDICT_BADGE[c.verdict] || M5_VERDICT_BADGE.unknown;
      const passPct = c.successRate == null ? '—' : `${Math.round(c.successRate * 100)}%`;
      const tps = c.tokPerSec == null ? '' : ` · ${c.tokPerSec} tok/s`;
      const lock = c.frozen ? ' 🔒' : '';
      const title = `${esc(tt)} × ${esc(model)}: ${badge.label}, ${passPct} pass${tps}${c.frozen ? ', frozen' : ''}`;
      return `<td class="m5-cell"><span class="m5-badge ${badge.cls}" title="${title}">${passPct}${esc(tps)}${lock}</span></td>`;
    }).join('');
    return `<tr><td class="m5-row-task">${esc(tt)}</td>${cellsHtml}</tr>`;
  }).join('');

  return `
    <h3>Capability Map <span class="m5-subtitle">task type × model — live from /ledger</span></h3>
    <div class="m5-legend">
      <span class="m5-badge m5-badge-viable">viable</span>
      <span class="m5-badge m5-badge-marginal">marginal</span>
      <span class="m5-badge m5-badge-notviable">not viable</span>
      <span class="m5-badge m5-badge-unknown">unknown</span>
      <span class="m5-legend-note">🔒 = frozen (latched) · cell shows pass% · tok/s</span>
    </div>
    <div class="m5-matrix-wrap">
      <table class="m5-matrix">
        <thead><tr><th class="m5-col-task">Task type</th>${headerCols}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

// staticFindings: string[] (HTML-safe, pre-escaped headline conclusions).
// generated: { bullets: string[], generatedAt, model } | null (the M5-generated, validated summary).
function m5FindingsCard(staticFindings, generated) {
  const headlines = (staticFindings || [])
    .map((f) => `<li>${f}</li>`) // STATIC_FINDINGS are authored as safe HTML (strong/&amp; entities)
    .join('');

  let generatedHtml;
  if (generated && Array.isArray(generated.bullets) && generated.bullets.length) {
    const bullets = generated.bullets.map((b) => `<li>${esc(b)}</li>`).join('');
    const stamp = generated.generatedAt ? formatAge(generated.generatedAt) : 'just now';
    generatedHtml = `
      <div class="m5-generated">
        <div class="m5-generated-head">Fresh takeaways</div>
        <ul class="m5-generated-list">${bullets}</ul>
        <div class="m5-generated-foot">✨ generated by the M5 (${esc(generated.model || 'mellum')}) · ${esc(stamp)}</div>
      </div>`;
  } else {
    generatedHtml = `
      <div class="m5-generated m5-generated-empty">
        <div class="m5-generated-foot">✨ live M5 summary unavailable right now — showing verified findings only.</div>
      </div>`;
  }

  return `
    <h3>What We Learned <span class="m5-subtitle">verified over the RQ5 battery</span></h3>
    <ul class="m5-findings">${headlines}</ul>
    ${generatedHtml}
  `;
}

// profile-based view (from docs/m5-routing.json) OR derived hint (from live ledger).
// snapshot: parsed m5-routing.json | null; derived: deriveRoutingFromLedger() rows | null; error: string.
function m5RoutingCard(snapshot, derived, error) {
  if (snapshot) {
    const profiles = Object.entries(snapshot.modelProfiles || {}).map(([name, p]) => `
      <div class="m5-profile">
        <div class="m5-profile-head"><span class="m5-profile-name">${esc(name)}</span>
          <span class="m5-profile-meta">${p.thinking ? 'thinking' : 'non-thinking'} · ${esc(String(p.tokPerSec ?? '—'))} tok/s · ${p.overallPass != null ? Math.round(p.overallPass * 100) + '% pass' : '—'}</span>
        </div>
        <div class="m5-profile-role">${esc(p.role || '')}</div>
      </div>`).join('');

    const routeRows = Object.entries(snapshot.routing || {}).map(([tt, r]) => {
      const verdict = r.verdict || 'unknown';
      const cls = verdict === 'delegate-local' ? 'm5-route-local' : verdict === 'escalate-frontier' ? 'm5-route-escalate' : 'm5-route-explore';
      const pass = r.passRate != null ? `${Math.round(r.passRate * 100)}%` : '—';
      const tps = r.tokPerSec != null ? ` · ${esc(String(r.tokPerSec))} tok/s` : '';
      return `<tr><td class="m5-row-task">${esc(tt)}</td><td>${esc(r.model || '—')}</td><td>${pass}${tps}</td><td><span class="m5-route-badge ${cls}">${esc(verdict)}</span></td></tr>`;
    }).join('');

    const gen = snapshot.generatedAt ? `<span class="m5-subtitle">snapshot ${esc(snapshot.generatedAt)}</span>` : '';
    return `
      <h3>Routing Plan ${gen}</h3>
      <div class="m5-global-rule"><strong>Global rule:</strong> ${esc(snapshot.globalRule || '')}</div>
      ${(snapshot.escalateToFrontier && snapshot.escalateToFrontier.length) ? `<div class="m5-rule-line"><strong>Always escalate:</strong> ${esc(snapshot.escalateToFrontier.join(', '))}</div>` : ''}
      ${(snapshot.avoidForShortTasks && snapshot.avoidForShortTasks.length) ? `<div class="m5-rule-line"><strong>Avoid for short tasks:</strong> ${esc(snapshot.avoidForShortTasks.join(', '))}</div>` : ''}
      <div class="m5-profiles">${profiles}</div>
      <div class="m5-matrix-wrap">
        <table class="m5-matrix">
          <thead><tr><th class="m5-col-task">Task type</th><th>Model</th><th>Pass / speed</th><th>Route</th></tr></thead>
          <tbody>${routeRows}</tbody>
        </table>
      </div>
    `;
  }

  // No snapshot file → derived hint from live ledger.
  if (derived && derived.length) {
    const rows = derived.map((d) => {
      const cls = d.recommendation === 'delegate-local' ? 'm5-route-local' : d.recommendation === 'escalate-frontier' ? 'm5-route-escalate' : 'm5-route-explore';
      const pass = d.successRate == null ? '—' : `${Math.round(d.successRate * 100)}%`;
      const tps = d.tokPerSec == null ? '' : ` · ${d.tokPerSec} tok/s`;
      return `<tr><td class="m5-row-task">${esc(d.taskType)}</td><td>${esc(d.model)}</td><td>${pass}${esc(tps)}</td><td><span class="m5-route-badge ${cls}">${esc(d.recommendation)}</span></td></tr>`;
    }).join('');
    return `
      <h3>Routing Hint <span class="m5-subtitle">derived from live /ledger (best model per task)</span></h3>
      <div class="m5-note">No routing snapshot configured (set <code>M5_ROUTING_JSON_PATH</code> for the full plan). Showing the best local model per task type by pass rate.</div>
      <div class="m5-matrix-wrap">
        <table class="m5-matrix">
          <thead><tr><th class="m5-col-task">Task type</th><th>Best model</th><th>Pass / speed</th><th>Route</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  // Neither snapshot nor ledger available.
  return `<h3>Routing</h3><div class="m5-note">Routing data unavailable${error ? ` — ${esc(error)}` : ''}.</div>`;
}

// summary: { downloaded: ModelInfo[], loaded: ModelInfo[], counts: { downloaded, loaded } }
//   from summarizeModels() in m5.js; error: optional error string from fetchModels().
// Renders a list of all models with a loaded (●) vs on-disk (○) badge per model.
// Degrades gracefully when error is set (mirrors how capability map handles ledger errors).
function m5ModelsCard(summary, error) {
  if (error) {
    return `<h3>Models on the M5</h3>
      <div class="m5-note">Models unavailable — ${esc(error)}. The gateway may be offline or unreachable from Heimdall's host.</div>`;
  }
  if (!summary || summary.counts.downloaded === 0) {
    return `<h3>Models on the M5</h3>
      <div class="m5-note">No models reported yet — the M5 gateway returned an empty list.</div>`;
  }

  // Human-readable byte size: show tenths of a GB, e.g. "4.2 GB", "0.7 GB".
  function fmtSize(bytes) {
    if (bytes == null || typeof bytes !== 'number') return null;
    return `${(bytes / 1e9).toFixed(1)} GB`;
  }

  const rows = summary.downloaded.map((m) => {
    const isLoaded = m && m.loaded === true;
    const dot = isLoaded
      ? '<span class="m5-model-dot m5-model-dot-loaded" title="Loaded in memory">●</span>'
      : '<span class="m5-model-dot m5-model-dot-disk" title="On disk">○</span>';
    const name = esc(m && (m.displayName || m.key) || '(unknown)');
    const sizePart = m && fmtSize(m.sizeBytes) ? `<span class="m5-model-meta">${esc(fmtSize(m.sizeBytes))}</span>` : '';
    const quantPart = m && m.quantization ? `<span class="m5-model-meta">${esc(m.quantization)}</span>` : '';
    const ctxPart = m && m.maxContextLength ? `<span class="m5-model-meta">${esc(String(Math.round(m.maxContextLength / 1024))) + 'k ctx'}</span>` : '';
    const stateBadge = isLoaded
      ? '<span class="m5-badge m5-badge-viable m5-model-badge">loaded</span>'
      : '<span class="m5-badge m5-badge-unknown m5-model-badge">on disk</span>';
    const metas = [sizePart, quantPart, ctxPart].filter(Boolean).join(' · ');
    return `
      <div class="m5-model-row">
        <span class="m5-model-name">${dot} ${name}</span>
        <span class="m5-model-details">${metas ? `${metas} · ` : ''}${stateBadge}</span>
      </div>`;
  }).join('');

  const { downloaded, loaded } = summary.counts;
  return `
    <h3>Models on the M5 <span class="m5-subtitle">live from /models</span></h3>
    <div class="m5-model-counts">${esc(String(downloaded))} downloaded · ${esc(String(loaded))} loaded in memory</div>
    <div class="m5-model-list">${rows}</div>
  `;
}

function m5SimpleModelsCard(summary, error) {
  if (error) return `<h3>Models</h3><div class="m5-note">Model list unavailable — ${esc(error)}.</div>`;
  if (!summary || summary.counts.downloaded === 0) {
    return '<h3>Models</h3><div class="m5-note">No models reported.</div>';
  }
  const name = (model) => esc(model && (model.displayName || model.key) || '(unknown)');
  const loaded = summary.loaded.map((model) => `<span class="m5-model-chip is-loaded">${name(model)}</span>`).join('');
  const ready = summary.downloaded.filter((model) => !model || model.loaded !== true)
    .map((model) => `<span class="m5-model-chip">${name(model)}</span>`).join('');
  return `<h3>Models</h3>
    <div class="m5-model-section"><div class="m5-model-section-label">Loaded now</div><div class="m5-model-chips">${loaded || '<span class="m5-muted">None</span>'}</div></div>
    <div class="m5-model-section"><div class="m5-model-section-label">Ready to load</div><div class="m5-model-chips">${ready || '<span class="m5-muted">None</span>'}</div></div>`;
}

function m5Duration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return `${minutes}m${remainder ? ` ${remainder}s` : ''}`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h${remainingMinutes ? ` ${remainingMinutes}m` : ''}`;
}

function m5RelativeTime(then, now) {
  const elapsed = new Date(now).getTime() - new Date(then).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return 'Unknown';
  if (elapsed < 60000) return 'Just now';
  if (elapsed < 3600000) return `${Math.floor(elapsed / 60000)}m ago`;
  if (elapsed < 86400000) return `${Math.floor(elapsed / 3600000)}h ago`;
  return `${Math.floor(elapsed / 86400000)}d ago`;
}

const M5_QUEUE_SOURCE = {
  evals: 'Eval', jobs: 'Heavy job', ask: 'Batch of questions', delegate: 'Delegated task', image: 'Image', code_loop: 'Code loop',
};
const M5_QUEUE_WAIT = {
  evals_paused: 'eval queue paused', no_free_slot: 'no free slot', memory: 'not enough memory', host_memory: 'not enough memory',
};
const M5_QUEUE_UNKNOWN = { jobs: 'heavy jobs', evals: 'the eval queue', evals_plan: 'when the eval queue opens or closes' };
const M5_DAY_MS = 86_400_000;
const M5_DECODE_REF_TPS = 150;
const M5_GAUGE_R = 41;
const M5_GAUGE_CIRC = 2 * Math.PI * M5_GAUGE_R;
const M5_GAUGE_ARC = M5_GAUGE_CIRC * (240 / 360);
const M5_GAUGE_START_DEG = 150;
const M5_GAUGE_SWEEP_DEG = 240;
const M5_GAUGE_TICKS = 24;

function m5GaugePolar(deg, radius) {
  const rad = (deg * Math.PI) / 180;
  return {
    x: 60 + Math.cos(rad) * radius,
    y: 60 + Math.sin(rad) * radius,
  };
}

function m5BuildGaugeScaleMarkup() {
  const ticks = [];
  const cuts = [];
  for (let i = 0; i <= M5_GAUGE_TICKS; i += 1) {
    const deg = M5_GAUGE_START_DEG + (i / M5_GAUGE_TICKS) * M5_GAUGE_SWEEP_DEG;
    const isMajor = i % 6 === 0;
    const p1 = m5GaugePolar(deg, isMajor ? 45.8 : 46.6);
    const p2 = m5GaugePolar(deg, isMajor ? 51.6 : 50.0);
    ticks.push(`<line class="m5-gauge-tick${isMajor ? ' is-major' : ''}" x1="${p1.x.toFixed(2)}" y1="${p1.y.toFixed(2)}" x2="${p2.x.toFixed(2)}" y2="${p2.y.toFixed(2)}"/>`);
    if (i > 0 && i < M5_GAUGE_TICKS) {
      const c1 = m5GaugePolar(deg, M5_GAUGE_R - 4.8);
      const c2 = m5GaugePolar(deg, M5_GAUGE_R + 4.8);
      cuts.push(`<line class="m5-gauge-seg-gap" x1="${c1.x.toFixed(2)}" y1="${c1.y.toFixed(2)}" x2="${c2.x.toFixed(2)}" y2="${c2.y.toFixed(2)}"/>`);
    }
  }
  return { ticks: ticks.join(''), cuts: cuts.join('') };
}

const M5_GAUGE_SCALE_MARKUP = m5BuildGaugeScaleMarkup();

function m5RenderRetroGauge({ label, value, unit = '', pct = null, tone = 'idle', glyph = '○', sub = '', scaleMin = '0', scaleMax = '100' }) {
  const clamped = typeof pct === 'number' && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null;
  const valLen = clamped != null ? (clamped / 100) * M5_GAUGE_ARC : 0;
  const trackDash = `${M5_GAUGE_ARC.toFixed(2)} ${M5_GAUGE_CIRC.toFixed(2)}`;
  const arcDash = `${valLen.toFixed(2)} ${M5_GAUGE_CIRC.toFixed(2)}`;
  const arcEl = clamped != null && valLen > 0
    ? `<circle class="m5-gauge-arc is-${esc(tone)}" cx="60" cy="60" r="${M5_GAUGE_R}" stroke-dasharray="${arcDash}" stroke-dashoffset="0" transform="rotate(${M5_GAUGE_START_DEG} 60 60)"/>`
    : '';
  let pointerEl = '';
  if (clamped != null) {
    const angleDeg = M5_GAUGE_START_DEG + (clamped / 100) * M5_GAUGE_SWEEP_DEG;
    const tip = m5GaugePolar(angleDeg, 32.5);
    const outer = m5GaugePolar(angleDeg, 47.0);
    const left = m5GaugePolar(angleDeg - 3.6, 48.2);
    const right = m5GaugePolar(angleDeg + 3.6, 48.2);
    pointerEl = `<line class="m5-gauge-needle-tip is-${esc(tone)}" x1="${tip.x.toFixed(2)}" y1="${tip.y.toFixed(2)}" x2="${outer.x.toFixed(2)}" y2="${outer.y.toFixed(2)}"/>`
      + `<polygon class="m5-gauge-pointer is-${esc(tone)}" points="${tip.x.toFixed(2)},${tip.y.toFixed(2)} ${left.x.toFixed(2)},${left.y.toFixed(2)} ${right.x.toFixed(2)},${right.y.toFixed(2)}"/>`;
  }
  const aria = `${label}: ${value}${unit ? ` ${unit}` : ''}${sub ? ` — ${sub}` : ''}`;
  return `<div class="m5-gauge is-${esc(tone)}" role="img" aria-label="${esc(aria)}">
    <div class="m5-gauge-dial">
      <svg class="m5-gauge-svg" viewBox="0 0 120 120" aria-hidden="true">
        <circle class="m5-gauge-bezel" cx="60" cy="60" r="57"/>
        <circle class="m5-gauge-rim" cx="60" cy="60" r="53.5"/>
        <circle class="m5-gauge-inner" cx="60" cy="60" r="51.5"/>
        <circle class="m5-gauge-track" cx="60" cy="60" r="${M5_GAUGE_R}" stroke-dasharray="${trackDash}" transform="rotate(${M5_GAUGE_START_DEG} 60 60)"/>
        ${arcEl}
        <g class="m5-gauge-seg-cuts">${M5_GAUGE_SCALE_MARKUP.cuts}</g>
        <g class="m5-gauge-ticks">${M5_GAUGE_SCALE_MARKUP.ticks}</g>
        ${pointerEl}
        <text class="m5-gauge-scale-label" x="30" y="101">${esc(String(scaleMin))}</text>
        <text class="m5-gauge-scale-label" x="90" y="101">${esc(String(scaleMax))}</text>
      </svg>
      <div class="m5-gauge-readout">
        <span class="m5-gauge-val">${esc(value)}</span>
        ${unit ? `<span class="m5-gauge-unit">${esc(unit)}</span>` : ''}
        <span class="m5-gauge-glyph" aria-hidden="true">${glyph}</span>
      </div>
    </div>
    <div class="m5-gauge-label">${esc(label)}</div>
    ${sub ? `<div class="m5-gauge-sub">${esc(sub)}</div>` : ''}
  </div>`;
}

/** Swedish local time; the date only when it is not today. */
function m5QueueTime(at, now) {
  const zone = { timeZone: 'Europe/Stockholm' };
  const day = (v) => new Date(v).toLocaleDateString('sv-SE', zone);
  const clock = new Date(at).toLocaleTimeString('sv-SE', { ...zone, hour: '2-digit', minute: '2-digit' });
  if (day(at) === day(now)) return clock;
  return `${new Date(at).toLocaleDateString('en-GB', { ...zone, weekday: 'short', day: 'numeric', month: 'short' })} ${clock}`;
}

function m5FormatCompactInt(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—';
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function m5FormatCompactMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec >= 10 ? sec.toFixed(0) : sec.toFixed(1)}s`;
  return m5Duration(ms);
}

function m5WaitReason(waitsFor) {
  const code = waitsFor.replace(/^fence:/, '');
  return Object.hasOwn(M5_QUEUE_WAIT, code) ? M5_QUEUE_WAIT[code] : code.replace(/_/g, ' ');
}

function m5WaitAge(queuedAt, generatedAt) {
  if (!queuedAt || !generatedAt) return null;
  const elapsed = Date.parse(generatedAt) - Date.parse(queuedAt);
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return null;
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m wait`;
  if (elapsed < M5_DAY_MS) return `${Math.floor(elapsed / 3_600_000)}h wait`;
  return `${Math.floor(elapsed / M5_DAY_MS)}d wait`;
}

function m5QueueCard({ queue, error }) {
  if (!queue) {
    return `<h3>Jobs</h3><div class="m5-note">Job list unavailable${error ? ` — ${esc(error)}` : ''}.</div>`;
  }
  const at = (v) => m5QueueTime(v, queue.generatedAt);
  const running = queue.items.filter((i) => i.state === 'running');
  const waiting = queue.items.filter((i) => i.state !== 'running');
  const modelCalls = queue.modelCalls && typeof queue.modelCalls === 'object' ? queue.modelCalls : null;
  const runningCalls = modelCalls && typeof modelCalls.running === 'number' && Number.isFinite(modelCalls.running)
    ? modelCalls.running
    : null;
  const waitingCalls = modelCalls && typeof modelCalls.waiting === 'number' && Number.isFinite(modelCalls.waiting)
    ? modelCalls.waiting
    : null;
  const isBusy = running.length > 0 || (runningCalls != null && runningCalls > 0);
  const gpuCount = runningCalls != null ? Math.max(runningCalls, running.length) : running.length;
  const queueDepth = waitingCalls != null ? Math.max(waitingCalls, waiting.length) : waiting.length;

  const holdItems = queue.blocks.map((b) => {
    const until = b.until ? ` until ${at(b.until)}` : '';
    if (b.kind === 'maintenance') return { tone: 'is-crit', glyph: '■', text: `Closed for maintenance${until}` };
    if (b.kind === 'model_hold') return { tone: 'is-crit', glyph: '■', text: `Reserved for ${b.name || 'one model'}${until}` };
    if (b.kind === 'key_hold') return { tone: 'is-warn', glyph: '▲', text: `Reserved for one key${until}` };
    return { tone: 'is-warn', glyph: '▲', text: 'Eval queue paused' };
  });
  for (const p of queue.planned) {
    holdItems.push({ tone: 'is-info', glyph: '◇', text: `Eval queue ${p.action === 'evals_resume' ? 'opens' : 'closes'} ${at(p.at)}` });
  }
  const holdsBanner = holdItems.length
    ? `<div class="m5-holds-banner" role="status" aria-label="Holds and scheduled windows">${holdItems.map((h) => `<span class="m5-hold-item ${h.tone}"><span aria-hidden="true">${h.glyph}</span> ${esc(h.text)}</span>`).join('')}</div>`
    : '';

  // The project comes first: it is what the owner looks for. The kind of job stays in the card's top row.
  const title = (item) => item.client || item.name || M5_QUEUE_SOURCE[item.source] || item.source;
  const origin = (item) => {
    if (item.client) return item.name ? [item.name] : [];
    return item.client === null && ['ask', 'delegate'].includes(item.source) ? ['project not stated'] : [];
  };

  const gpuCard = (item) => {
    const kind = M5_QUEUE_SOURCE[item.source] || item.source;
    const facts = origin(item);
    if (item.progress) facts.push(`${item.progress.done} of ${item.progress.total} done`);
    if (item.startedAt) facts.push(`since ${at(item.startedAt)}`);
    if (item.endsBy) facts.push(`ends by ${at(item.endsBy)}`);
    const hasBar = item.progress && item.progress.total > 0;
    const pct = hasBar ? Math.max(0, Math.min(100, Math.round((item.progress.done / item.progress.total) * 100))) : 0;
    const progressBar = hasBar
      ? `<div class="m5-pipe-progress" role="progressbar" aria-label="${esc(title(item))} progress" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>`
      : '';
    return `<li class="m5-pipe-card is-running">
      <div class="m5-pipe-card-top">
        <span class="m5-pipe-source">${esc(kind)}</span>
        <span class="m5-pipe-live"><span class="m5-pulse-dot" aria-hidden="true"></span>active</span>
      </div>
      <div class="m5-pipe-name">${esc(title(item))}</div>
      ${progressBar}
      ${facts.length ? `<div class="m5-pipe-facts">${esc(facts.join(' · '))}</div>` : ''}
    </li>`;
  };

  const waitCard = (item, idx) => {
    const kind = M5_QUEUE_SOURCE[item.source] || item.source;
    const facts = origin(item);
    if (item.progress) facts.push(`${item.progress.done} of ${item.progress.total} done`);
    if (item.state === 'unknown') facts.push('state unknown');
    if (item.queuedAt) facts.push(`queued ${at(item.queuedAt)}`);
    if (item.waitsFor) facts.push(m5WaitReason(item.waitsFor));
    const waitAge = item.queuedAt ? m5WaitAge(item.queuedAt, queue.generatedAt) : null;
    return `<li class="m5-pipe-card is-waiting">
      <div class="m5-pipe-card-top">
        <span class="m5-pipe-pos">#${idx + 1}</span>
        <span class="m5-pipe-source">${esc(kind)}</span>
        ${waitAge ? `<span class="m5-pipe-age">${esc(waitAge)}</span>` : ''}
      </div>
      <div class="m5-pipe-name">${esc(title(item))}</div>
      ${facts.length ? `<div class="m5-pipe-facts">${esc(facts.join(' · '))}</div>` : ''}
    </li>`;
  };

  const missingQueues = queue.unknown.filter((u) => u !== 'evals_plan');
  const none = missingQueues.length ? 'None known' : 'None';
  const gpuBody = running.length
    ? `<ul class="m5-pipe-cards">${running.map(gpuCard).join('')}</ul>`
    : (isBusy
      ? `<div class="m5-pipe-busy-summary"><span class="m5-pulse-dot" aria-hidden="true"></span> ${esc(String(runningCalls))} active model call${runningCalls === 1 ? '' : 's'} on GPU</div>`
      : '<div class="m5-pipe-idle"><span aria-hidden="true">●</span> GPU free · ready for inference</div>');
  const queueBody = waiting.length
    ? `<ul class="m5-pipe-cards is-fifo">${waiting.map(waitCard).join('')}</ul>`
    : (waitingCalls != null && waitingCalls > 0
      ? `<div class="m5-pipe-wait-summary">▲ ${esc(String(waitingCalls))} queued model call${waitingCalls === 1 ? '' : 's'} · <span class="m5-muted">${none}</span></div>`
      : `<div class="m5-pipe-empty"><span class="m5-muted">${none}</span></div>`);

  const gpuBadge = isBusy
    ? `<span class="m5-stage-badge is-active"><span class="m5-pulse-dot" aria-hidden="true"></span> ${esc(String(gpuCount))} active</span>`
    : '<span class="m5-stage-badge is-idle"><span aria-hidden="true">●</span> IDLE</span>';
  const queueBadge = queueDepth > 0
    ? `<span class="m5-stage-badge is-warn"><span aria-hidden="true">▲</span> ${esc(String(queueDepth))} waiting</span>`
    : '<span class="m5-stage-badge is-idle">0 waiting</span>';

  const hidden = Math.max(0, queue.total - queue.items.length);
  return `<h3>Jobs</h3>
    ${holdsBanner}
    <div class="m5-pipeline">
      <section class="m5-stage m5-stage-gpu ${isBusy ? 'is-busy' : 'is-idle'}" aria-label="On GPU now">
        <div class="m5-stage-head">
          <span class="m5-stage-title">On GPU now</span>
          ${gpuBadge}
        </div>
        ${gpuBody}
      </section>
      <div class="m5-pipe-arrow" aria-hidden="true">‹</div>
      <section class="m5-stage m5-stage-queue ${queueDepth > 0 ? 'is-waiting' : 'is-idle'}" aria-label="In queue, waiting">
        <div class="m5-stage-head">
          <span class="m5-stage-title">In queue · Waiting</span>
          ${queueBadge}
        </div>
        ${queueBody}
      </section>
    </div>
    ${hidden ? `<div class="m5-note">${esc(String(hidden))} more not listed.</div>` : ''}
    ${queue.unknown.length ? `<div class="m5-note m5-queue-unknown"><strong>Could not read</strong> ${esc(queue.unknown.map((u) => M5_QUEUE_UNKNOWN[u]).join(' or '))}.${missingQueues.length ? ' There may be more jobs.' : ''}</div>` : ''}`;
}

function m5ExtractPerf24h(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const pickPct = (src, keys) => {
    if (!src || typeof src !== 'object') return null;
    for (const k of keys) {
      const v = src[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue;
      if (/Pct$|Percent$/.test(k)) return v <= 100 ? v : null;
      return v <= 1 ? v * 100 : (v <= 100 ? v : null);
    }
    return null;
  };
  const pickPos = (src, keys) => {
    if (!src || typeof src !== 'object') return null;
    for (const k of keys) {
      const v = src[k];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    }
    return null;
  };
  const pickInt = (src, k) => {
    const v = src && src[k];
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
  };
  const sources = [usage.last24HoursPerformance, usage.performance24h, usage];
  let prefixCacheHitRatePct = null;
  let decodeTokPerSec = null;
  let okRatePct = null;
  let okCount = null;
  let errorCount = null;
  for (const s of sources) {
    if (prefixCacheHitRatePct == null) prefixCacheHitRatePct = pickPct(s, ['prefixCacheHitRatePct', 'prefixCacheHitRate']);
    if (decodeTokPerSec == null) {
      decodeTokPerSec = pickPos(s, [
        'decodeTokPerSec',
        'decodeTokPerSecMedian',
        'decodeTokPerSecMean',
        'decodeTokensPerSec',
        'medianDecodeTokPerSec',
        'meanDecodeTokPerSec',
      ]);
    }
    if (okRatePct == null) okRatePct = pickPct(s, ['okRatePct', 'successRatePct', 'okRate', 'successRate']);
    if (okCount == null) okCount = pickInt(s, 'okCount');
    if (errorCount == null) errorCount = pickInt(s, 'errorCount');
  }
  if (prefixCacheHitRatePct == null && decodeTokPerSec == null && okRatePct == null) return null;
  return { prefixCacheHitRatePct, decodeTokPerSec, okRatePct, okCount, errorCount };
}

function m5ResolveGpuMemory(hostMemory, residency) {
  if (
    hostMemory
    && typeof hostMemory.gpu_mem_used_bytes === 'number' && Number.isFinite(hostMemory.gpu_mem_used_bytes) && hostMemory.gpu_mem_used_bytes >= 0
    && typeof hostMemory.gpu_mem_total_bytes === 'number' && Number.isFinite(hostMemory.gpu_mem_total_bytes) && hostMemory.gpu_mem_total_bytes > 0
  ) {
    return { used: hostMemory.gpu_mem_used_bytes, total: hostMemory.gpu_mem_total_bytes, source: 'fleet push' };
  }
  const hm = residency && residency.hostMemory;
  if (
    hm
    && typeof hm.gttUsedBytes === 'number' && Number.isFinite(hm.gttUsedBytes) && hm.gttUsedBytes >= 0
    && typeof hm.gttTotalBytes === 'number' && Number.isFinite(hm.gttTotalBytes) && hm.gttTotalBytes > 0
  ) {
    return { used: hm.gttUsedBytes, total: hm.gttTotalBytes, source: 'residency' };
  }
  return null;
}

function m5RenderLoadedPills(residency, models) {
  const catalog = new Map();
  if (Array.isArray(models)) {
    for (const m of models) {
      if (!m || typeof m !== 'object') continue;
      const id = m.key || m.id || m.displayName;
      if (typeof id === 'string' && id) catalog.set(id, m);
    }
  }
  const merged = new Map();
  if (residency && Array.isArray(residency.models)) {
    for (const r of residency.models) {
      if (!r || typeof r !== 'object' || typeof r.model !== 'string' || !r.model) continue;
      const cat = catalog.get(r.model) || {};
      merged.set(r.model, {
        id: r.model,
        label: (typeof cat.displayName === 'string' && cat.displayName) || r.model,
        type: (typeof cat.type === 'string' && cat.type) || null,
        activityState: typeof r.activityState === 'string' ? r.activityState : null,
        activeCount: typeof r.activeCount === 'number' && Number.isFinite(r.activeCount) ? r.activeCount : 0,
      });
    }
  }
  if (Array.isArray(models)) {
    for (const m of models) {
      if (!m || typeof m !== 'object' || m.loaded !== true) continue;
      const id = m.key || m.displayName;
      if (typeof id !== 'string' || !id || merged.has(id)) continue;
      merged.set(id, {
        id,
        label: (typeof m.displayName === 'string' && m.displayName) || id,
        type: (typeof m.type === 'string' && m.type) || null,
        activityState: null,
        activeCount: 0,
      });
    }
  }
  if (merged.size === 0) return '';
  const pills = [...merged.values()].map((m) => {
    const isActive = m.activityState === 'serving' || m.activeCount > 0;
    const isEmbed = !isActive && (m.type === 'embedding' || /embed/i.test(m.id) || /embed/i.test(m.label));
    if (isActive) {
      const suffix = m.activeCount > 1 ? ` (${Math.floor(m.activeCount)})` : '';
      return `<span class="m5-loaded-pill is-active"><span class="m5-pulse-dot" aria-hidden="true"></span>${esc(m.label)} <small>active${esc(suffix)}</small></span>`;
    }
    if (isEmbed) {
      return `<span class="m5-loaded-pill is-embed"><span aria-hidden="true">◆</span>${esc(m.label)} <small>embed</small></span>`;
    }
    return `<span class="m5-loaded-pill is-idle"><span aria-hidden="true">○</span>${esc(m.label)} <small>idle</small></span>`;
  }).join('');
  return `<div class="m5-loaded-pills" aria-label="Loaded models">${pills}</div>`;
}

function m5LiveClientLabel(entry) {
  // Defense-in-depth: never render any guest alias/identifier even if passed directly.
  if (!entry || entry.tier === 'guest') return 'guest';
  return typeof entry.client === 'string' && entry.client.trim() ? entry.client.trim() : 'owner';
}

function m5RenderLiveProjects(usage) {
  const live = usage && usage.liveActivity && typeof usage.liveActivity === 'object'
    ? usage.liveActivity
    : null;
  const activeList = live && Array.isArray(live.active) ? live.active : [];
  const waitingList = live && Array.isArray(live.waiting) ? live.waiting : [];
  const fallbackActiveCount = usage && typeof usage.activeRequests === 'number' && Number.isFinite(usage.activeRequests)
    ? usage.activeRequests
    : 0;
  const hasActive = live ? activeList.length > 0 : fallbackActiveCount > 0;
  const hasWaiting = waitingList.length > 0;

  let activeHtml;
  if (live) {
    if (activeList.length > 0) {
      activeHtml = activeList.map((entry) => {
        const isGuest = entry.tier === 'guest';
        const label = m5LiveClientLabel(entry);
        const modelPart = entry.model
          ? `<span class="m5-live-sep" aria-hidden="true">·</span><span class="m5-live-model">${esc(entry.model)}</span>`
          : '';
        return `<span class="m5-live-pill is-active${isGuest ? ' is-guest' : ''}">`
          + `<span class="m5-pulse-dot" aria-hidden="true"></span>`
          + `<strong>${esc(label)}</strong>${modelPart}`
          + `<span class="m5-live-sep" aria-hidden="true">·</span>`
          + `<span class="m5-live-time">${esc(m5Duration(entry.elapsedMs))}</span>`
          + `</span>`;
      }).join('');
    } else {
      activeHtml = '<span class="m5-live-idle"><span aria-hidden="true">●</span> Idle — no active GPU calls</span>';
    }
  } else if (fallbackActiveCount > 0) {
    activeHtml = `<span class="m5-live-fallback"><span class="m5-pulse-dot" aria-hidden="true"></span> ${esc(String(fallbackActiveCount))} active model call${fallbackActiveCount === 1 ? '' : 's'} on GPU</span>`;
  } else {
    activeHtml = '<span class="m5-live-idle"><span aria-hidden="true">●</span> Idle now</span>';
  }

  let waitingHtml;
  if (hasWaiting) {
    waitingHtml = waitingList.map((entry) => {
      const isGuest = entry.tier === 'guest';
      const label = m5LiveClientLabel(entry);
      const modelPart = entry.model
        ? `<span class="m5-live-sep" aria-hidden="true">·</span><span class="m5-live-model">${esc(entry.model)}</span>`
        : '';
      return `<span class="m5-live-pill is-waiting${isGuest ? ' is-guest' : ''}">`
        + `<span aria-hidden="true">⏳</span>`
        + `<strong>${esc(label)}</strong>${modelPart}`
        + `<span class="m5-live-sep" aria-hidden="true">·</span>`
        + `<span class="m5-live-time">waiting ${esc(m5Duration(entry.waitMs))}</span>`
        + `</span>`;
    }).join('');
  } else {
    waitingHtml = '<span class="m5-live-queue-empty">0 waiting</span>';
  }

  const meta = live
    ? `${activeList.length} active · ${waitingList.length} waiting`
    : (fallbackActiveCount > 0 ? `${fallbackActiveCount} active · count only` : 'Idle');

  return `<section class="m5-live-projects${hasActive ? ' is-busy' : ''}${hasWaiting ? ' has-waiting' : ''}" aria-label="Live projects and queue">
    <div class="m5-live-projects-head">
      <h4>Live projects &amp; queue</h4>
      <span class="m5-live-projects-meta">${esc(meta)}</span>
    </div>
    <div class="m5-live-projects-grid">
      <div class="m5-live-band m5-live-band-gpu">
        <span class="m5-live-band-label">ON GPU NOW</span>
        <div class="m5-live-pill-list">${activeHtml}</div>
      </div>
      <div class="m5-live-band m5-live-band-queue">
        <span class="m5-live-band-label">IN QUEUE</span>
        <div class="m5-live-pill-list">${waitingHtml}</div>
      </div>
    </div>
  </section>`;
}

function m5RenderClientBreakdown(clients) {
  if (clients === undefined || clients === null) {
    return `<div class="m5-clients m5-clients-empty">
      <div class="m5-audience-head"><h4>Projects · Last 24h</h4><span>Owner breakdown</span></div>
      <div class="m5-note">Awaiting INFER-780 — per-project breakdown is not reported by this gateway yet.</div>
    </div>`;
  }
  if (!Array.isArray(clients) || clients.length === 0) {
    return `<div class="m5-clients m5-clients-empty">
      <div class="m5-audience-head"><h4>Projects · Last 24h</h4><span>Owner breakdown</span></div>
      <div class="m5-note">No attributed owner project requests in last 24h.</div>
    </div>`;
  }
  const totalRequests = clients.reduce((sum, row) => sum + (row.requests || 0), 0);
  const rows = clients.map((row) => {
    const sharePct = totalRequests > 0 ? Math.round((row.requests / totalRequests) * 100) : 0;
    const isOther = row.client === 'other';
    const reqLabel = `${row.requests} req${row.requests === 1 ? '' : 's'}`;
    const timeLabel = m5Duration(row.activeMs);
    const tokLabel = `${m5FormatCompactInt(row.totalTokens)} tok`;
    return `<div class="m5-client-row${isOther ? ' is-other' : ''}">
      <span class="m5-client-name" title="${esc(row.client)}">${esc(row.client)}</span>
      <span class="m5-client-track" role="img" aria-label="${esc(row.client)}: ${sharePct}% of attributed owner requests">
        <span class="m5-client-bar${isOther ? ' is-other' : ''}${row.requests > 0 ? ' is-nonzero' : ''}" style="width:${sharePct}%"></span>
      </span>
      <span class="m5-client-reqs">${esc(reqLabel)}</span>
      <span class="m5-client-time">${esc(timeLabel)}</span>
      <span class="m5-client-tok" title="${esc(String(row.totalTokens))} tokens">${esc(tokLabel)}</span>
    </div>`;
  }).join('');
  return `<div class="m5-clients">
    <div class="m5-audience-head"><h4>Projects · Last 24h</h4><span>Owner projects · share of ${esc(String(totalRequests))} request${totalRequests === 1 ? '' : 's'}</span></div>
    <div class="m5-client-list">${rows}</div>
  </div>`;
}

function m5RenderGuestBreakdown(breakdown) {
  if (breakdown === undefined || breakdown === null) {
    return `<div class="m5-guest m5-guest-empty">
      <div class="m5-audience-head"><h4>Guest workload (7d)</h4><span>Content-blind aggregate</span></div>
      <div class="m5-note">Awaiting INFER-771 — guest breakdown is not reported by this gateway yet.</div>
    </div>`;
  }
  const byModel = Array.isArray(breakdown.byModel) ? breakdown.byModel : [];
  const byOutcome = Array.isArray(breakdown.byOutcome) ? breakdown.byOutcome : [];
  if (byModel.length === 0 && byOutcome.length === 0) {
    return `<div class="m5-guest m5-guest-empty">
      <div class="m5-audience-head"><h4>Guest workload (7d)</h4><span>Content-blind aggregate</span></div>
      <div class="m5-note">No guest traffic in last 7 days.</div>
    </div>`;
  }
  const outcomePills = byOutcome.map((o) => {
    const out = String(o.outcome || 'unknown');
    const isOk = out === 'ok';
    const isErr = /error|fail|timeout|5\d\d/.test(out);
    const tone = isOk ? 'is-ok' : (isErr ? 'is-crit' : 'is-warn');
    const glyph = isOk ? '●' : (isErr ? '■' : '▲');
    const label = o.errorClass ? `${out} · ${o.errorClass}` : out;
    return `<span class="m5-guest-pill ${tone}"><span aria-hidden="true">${glyph}</span> ${esc(label)}: ${esc(String(o.requests))}</span>`;
  }).join('');
  const modelRows = byModel.map((m) => `<tr>
      <td class="m5-guest-model">${esc(m.model)}</td>
      <td class="is-num">${esc(String(m.requests))}</td>
      <td class="is-num" title="${esc(String(m.totalTokens))} total tokens (${esc(String(m.promptTokens))} prompt / ${esc(String(m.completionTokens))} completion)">${esc(m5FormatCompactInt(m.totalTokens))}</td>
      <td class="is-num">${esc(m5FormatCompactMs(m.medianTotalMs))} / ${esc(m5FormatCompactMs(m.p95TotalMs))}</td>
      <td class="is-num">${esc(m5FormatCompactMs(m.medianQueueWaitMs))} / ${esc(m5FormatCompactMs(m.p95QueueWaitMs))}</td>
    </tr>`).join('');
  return `<div class="m5-guest">
    <div class="m5-audience-head"><h4>Guest workload (7d)</h4><span>Content-blind · model totals &amp; latency percentiles</span></div>
    ${outcomePills ? `<div class="m5-guest-outcomes" aria-label="Guest outcomes">${outcomePills}</div>` : ''}
    ${modelRows ? `<div class="m5-guest-table-wrap">
      <table class="m5-guest-table">
        <thead><tr><th>Model</th><th class="is-num">Reqs</th><th class="is-num">Tokens</th><th class="is-num">Total p50 / p95</th><th class="is-num">Wait p50 / p95</th></tr></thead>
        <tbody>${modelRows}</tbody>
      </table>
    </div>` : ''}
  </div>`;
}

function m5RenderCockpitGauges({ usage, hostMemory, residency, models }) {
  const gpu = m5ResolveGpuMemory(hostMemory, residency);
  const gpuPct = gpu ? (gpu.used / gpu.total) * 100 : null;
  const gpuTone = gpuPct == null ? 'idle' : (gpuPct >= 92 ? 'crit' : (gpuPct >= 80 ? 'warn' : 'ok'));
  const gpuGlyph = gpuTone === 'crit' ? '■' : (gpuTone === 'warn' ? '▲' : (gpuTone === 'ok' ? '●' : '○'));
  const gpuGauge = m5RenderRetroGauge({
    label: 'GPU memory',
    value: gpu ? (gpu.used / (1024 ** 3)).toFixed(1) : '—',
    unit: gpu ? 'GiB' : '',
    pct: gpuPct,
    tone: gpuTone,
    glyph: gpuGlyph,
    sub: gpu ? `of ${(gpu.total / (1024 ** 3)).toFixed(1)} GiB · ${Math.round(gpuPct)}%` : 'no telemetry',
    scaleMin: '0',
    scaleMax: gpu ? `${Math.round(gpu.total / (1024 ** 3))}` : '100',
  });

  const utilPct = Math.min(100, (usage.last24Hours.requestTimeMs / M5_DAY_MS) * 100);
  const utilTone = utilPct >= 95 ? 'crit' : (utilPct >= 75 ? 'warn' : 'info');
  const utilGlyph = utilTone === 'crit' ? '■' : (utilTone === 'warn' ? '▲' : '●');
  const utilGauge = m5RenderRetroGauge({
    label: '24h GPU util',
    value: utilPct >= 10 ? utilPct.toFixed(0) : utilPct.toFixed(1),
    unit: '%',
    pct: utilPct,
    tone: utilTone,
    glyph: utilGlyph,
    sub: `${m5Duration(usage.last24Hours.requestTimeMs)} req time`,
  });

  const perf = m5ExtractPerf24h(usage);
  const cachePct = perf ? perf.prefixCacheHitRatePct : null;
  const cacheTone = cachePct == null ? 'idle' : (cachePct >= 50 ? 'ok' : (cachePct >= 20 ? 'warn' : 'info'));
  const cacheGlyph = cachePct == null ? '○' : (cacheTone === 'ok' ? '●' : '▲');
  const cacheGauge = m5RenderRetroGauge({
    label: 'Prefix cache',
    value: cachePct != null ? (cachePct >= 10 ? cachePct.toFixed(0) : cachePct.toFixed(1)) : '—',
    unit: cachePct != null ? '%' : '',
    pct: cachePct,
    tone: cacheTone,
    glyph: cacheGlyph,
    sub: cachePct != null ? 'trailing 24h hit rate' : 'awaiting INFER-772',
  });

  const tps = perf ? perf.decodeTokPerSec : null;
  const tpsPct = tps != null ? Math.min(100, (tps / M5_DECODE_REF_TPS) * 100) : null;
  const decodeGauge = m5RenderRetroGauge({
    label: 'Decode speed',
    value: tps != null ? (tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)) : '—',
    unit: tps != null ? 'tok/s' : '',
    pct: tpsPct,
    tone: tps != null ? 'warn' : 'idle',
    glyph: tps != null ? '●' : '○',
    sub: tps != null ? 'trailing 24h' : 'awaiting INFER-772',
    scaleMin: '0',
    scaleMax: String(M5_DECODE_REF_TPS),
  });

  const okPct = perf ? perf.okRatePct : null;
  const okTone = okPct == null ? 'idle' : (okPct >= 98 ? 'ok' : (okPct >= 90 ? 'warn' : 'crit'));
  const okGlyph = okPct == null ? '○' : (okTone === 'crit' ? '■' : (okTone === 'warn' ? '▲' : '●'));
  const okSub = okPct == null
    ? 'awaiting INFER-772'
    : (perf.okCount != null && perf.errorCount != null
      ? `${perf.okCount} ok · ${perf.errorCount} err`
      : 'trailing 24h');
  const okGauge = m5RenderRetroGauge({
    label: 'OK rate',
    value: okPct != null ? (Number.isInteger(okPct) || okPct >= 99.5 ? okPct.toFixed(0) : okPct.toFixed(1)) : '—',
    unit: okPct != null ? '%' : '',
    pct: okPct,
    tone: okTone,
    glyph: okGlyph,
    sub: okSub,
  });

  const loadedPills = m5RenderLoadedPills(residency, models);
  return `<div class="m5-cockpit-strip">
    <div class="m5-gauges">${gpuGauge}${utilGauge}${cacheGauge}${decodeGauge}${okGauge}</div>
    ${loadedPills}
  </div>`;
}

function m5OverviewCard({ health, usage, error, hostMemory = null, residency = null, models = null }) {
  const online = health && health.ok === true;
  const healthLabel = online ? 'Online' : 'Unavailable';
  const healthDetail = online ? 'Ready for inference' : 'The live health check did not answer';
  if (!usage) {
    return `<div class="m5-overview-head"><div><h3>M5 right now</h3><div class="m5-live-state"><span class="m5-live-dot ${online ? 'is-online' : 'is-offline'}"></span>${healthLabel}</div><div class="m5-live-detail">${healthDetail}</div></div></div>
      <div class="m5-note m5-usage-unavailable"><strong>Usage data unavailable</strong>${error ? ` — ${esc(error)}` : ''}. Live health and usage history are checked separately.</div>`;
  }

  const active = usage.activeRequests > 0
    ? `${usage.activeRequests} request${usage.activeRequests === 1 ? '' : 's'} running`
    : 'Idle now';
  const lastUsed = usage.lastUsedAt ? m5RelativeTime(usage.lastUsedAt, usage.generatedAt) : 'No recorded use';
  const byTier = usage.last24HoursByTier;
  const comparedRequests = byTier.owner.requests + byTier.guest.requests + byTier.other.requests;
  const requestShare = (requests) => comparedRequests > 0
    ? Math.round((requests / comparedRequests) * 100)
    : 0;
  const audienceItem = (label, window) => `<div class="m5-audience-item">
      <span>${esc(label)}</span><strong>${esc(String(window.requests))} request${window.requests === 1 ? '' : 's'}</strong>
      <small>${window.requestTimeMs > 0 ? `${esc(m5Duration(window.requestTimeMs))} request time` : 'No request time'}</small>
    </div>`;
  const otherItem = byTier.other.requests > 0 ? audienceItem('Other', byTier.other) : '';
  const surfaceWindow = (title, split) => {
    const direct = {
      requests: split.directApi.requests + split.mcp.requests,
      requestTimeMs: split.directApi.requestTimeMs + split.mcp.requestTimeMs,
    };
    const delegated = {
      requests: split.delegate.requests + split.harness.requests,
      requestTimeMs: split.delegate.requestTimeMs + split.harness.requestTimeMs,
    };
    const total = direct.requests + delegated.requests;
    const directShare = total > 0 ? Math.round((direct.requests / total) * 100) : 0;
    const delegatedShare = total > 0 ? 100 - directShare : 0;
    const segShare = (n) => (total > 0 ? Math.round((n / total) * 100) : 0);
    const surfaceItem = (label, group, share, detail) => `<div class="m5-audience-item">
        <span>${esc(label)}</span><strong>${esc(String(group.requests))} request${group.requests === 1 ? '' : 's'}${total > 0 ? ` (${share}%)` : ''}</strong>
        <small>${group.requestTimeMs > 0 ? `${esc(m5Duration(group.requestTimeMs))} request time` : 'No request time'}${detail ? ` · ${esc(detail)}` : ''}</small>
      </div>`;
    const directDetail = direct.requests > 0
      ? `API ${split.directApi.requests} · MCP ${split.mcp.requests}`
      : '';
    const delegatedDetail = delegated.requests > 0
      ? `Delegate ${split.delegate.requests} · Harness ${split.harness.requests}`
      : '';
    return `<div class="m5-surface-window">
        <div class="m5-surface-window-head"><span>${esc(title)}</span><span>${total === 0 ? 'No requests' : `${esc(String(total))} request${total === 1 ? '' : 's'}`}</span></div>
        <div class="m5-audience-track m5-surface-track" role="img" aria-label="${esc(title)}: direct inference ${directShare}%, harness delegation ${delegatedShare}%">
          <span class="is-harness" style="width:${segShare(split.harness.requests)}%" title="harness: ${split.harness.requests}"></span>
          <span class="is-delegate" style="width:${segShare(split.delegate.requests)}%" title="delegate: ${split.delegate.requests}"></span>
          <span class="is-mcp" style="width:${segShare(split.mcp.requests)}%" title="mcp: ${split.mcp.requests}"></span>
          <span class="is-api" style="width:${segShare(split.directApi.requests)}%" title="directApi: ${split.directApi.requests}"></span>
        </div>
        <div class="m5-surface-legend">
          <span><i class="is-harness" aria-hidden="true"></i>harness ${split.harness.requests}</span>
          <span><i class="is-delegate" aria-hidden="true"></i>delegate ${split.delegate.requests}</span>
          <span><i class="is-mcp" aria-hidden="true"></i>mcp ${split.mcp.requests}</span>
          <span><i class="is-api" aria-hidden="true"></i>directApi ${split.directApi.requests}</span>
        </div>
        <div class="m5-audience-items">
          ${surfaceItem('Direct inference', direct, directShare, directDetail)}
          ${surfaceItem('Harness delegation', delegated, delegatedShare, delegatedDetail)}
        </div>
      </div>`;
  };
  const surfaceWindows = [];
  if (usage.last24HoursBySurface) surfaceWindows.push(surfaceWindow('Last 24 hours', usage.last24HoursBySurface));
  if (usage.last7DaysBySurface) surfaceWindows.push(surfaceWindow('Last 7 days', usage.last7DaysBySurface));
  const surfaceSection = surfaceWindows.length
    ? `<div class="m5-surface">
      <div class="m5-audience-head"><h4>Direct inference vs harness delegation</h4><span>Share of requests · counts and request time</span></div>
      <div class="m5-surface-grid">${surfaceWindows.join('')}</div>
    </div>`
    : '';
  const liveProjectsSection = m5RenderLiveProjects(usage);
  const clientsSection = m5RenderClientBreakdown(usage.last24HoursByClient);
  const guestSection = m5RenderGuestBreakdown(usage.last7DaysGuestBreakdown);
  const days = [...usage.daily].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 7);
  const maxRequests = Math.max(1, ...days.map((day) => day.requests));
  const rows = days.map((day) => {
    const label = new Date(`${day.date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    const width = Math.round((day.requests / maxRequests) * 100);
    return `<div class="m5-activity-row">
      <time class="m5-activity-date" datetime="${esc(day.date)}">${esc(label)}</time>
      <span class="m5-activity-track"><span class="m5-activity-bar" style="width:${width}%"></span></span>
      <span class="m5-activity-count">${day.requests === 0 ? 'No activity' : `${esc(String(day.requests))} request${day.requests === 1 ? '' : 's'}`}</span>
      <span class="m5-activity-time">${day.requestTimeMs === 0 ? '—' : esc(m5Duration(day.requestTimeMs))}</span>
    </div>`;
  }).join('');

  return `<div class="m5-overview-head">
      <div><h3>M5 right now</h3><div class="m5-live-state"><span class="m5-live-dot ${online ? 'is-online' : 'is-offline'}"></span>${healthLabel}</div><div class="m5-live-detail">${healthDetail}</div></div>
      <div class="m5-now">${esc(active)}</div>
    </div>
    ${m5RenderCockpitGauges({ usage, hostMemory, residency, models })}
    ${liveProjectsSection}
    <div class="m5-essentials">
      <div><div class="m5-essential-value">${esc(String(usage.last24Hours.requests))}</div><div class="m5-essential-label">Requests · last 24 hours</div></div>
      <div><div class="m5-essential-value">${esc(m5Duration(usage.last24Hours.requestTimeMs))}</div><div class="m5-essential-label">M5 request time · last 24 hours</div></div>
      <div><div class="m5-essential-value">${esc(lastUsed)}</div><div class="m5-essential-label">Last used</div></div>
    </div>
    <div class="m5-audience">
      <div class="m5-audience-head"><h4>You vs guests</h4><span>Last 24 hours · share of requests</span></div>
      <div class="m5-audience-track" role="img" aria-label="You ${requestShare(byTier.owner.requests)}%, guests ${requestShare(byTier.guest.requests)}%${byTier.other.requests > 0 ? `, other ${requestShare(byTier.other.requests)}%` : ''}">
        <span class="is-owner" style="width:${requestShare(byTier.owner.requests)}%"></span>
        <span class="is-guest" style="width:${requestShare(byTier.guest.requests)}%"></span>
        ${byTier.other.requests > 0 ? `<span class="is-other" style="width:${requestShare(byTier.other.requests)}%"></span>` : ''}
      </div>
      <div class="m5-audience-items">
        ${audienceItem('You', byTier.owner)}
        ${audienceItem('Guests', byTier.guest)}
        ${otherItem}
      </div>
    </div>
    ${surfaceSection}
    ${clientsSection}
    ${guestSection}
    <div class="m5-activity"><div class="m5-activity-head"><h4>Last 7 days</h4><span>Requests · request time</span></div>${rows}</div>
    <div class="m5-usage-foot">Admitted inference requests recorded by the gateway · request time is wall-clock, not GPU load · newest day first</div>`;
}

function m5FormatGiB(bytes) {
  if (bytes == null || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`;
}

function m5PctTone(pct) {
  if (!Number.isFinite(pct)) return 'is-stale';
  if (pct >= 92) return 'is-crit';
  if (pct >= 80) return 'is-warn';
  return 'is-ok';
}

function m5FormatTtl(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
  }
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`;
}

function m5FormatAgeFromMs(tsMs, now = Date.now()) {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs < 0) return null;
  const diff = now - tsMs;
  if (diff < 0) return 'just now';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h ago`;
}

function m5RenderGpuAttribution(residency) {
  const attr = residency && residency.gpuAttribution;
  if (!attr || typeof attr !== 'object') return { html: '', warn: false };
  if (attr.inUseWhileNothingResident === true) {
    const hasBytes = typeof attr.unattributedGpuBytes === 'number'
      && Number.isFinite(attr.unattributedGpuBytes)
      && attr.unattributedGpuBytes > 0;
    const suffix = hasBytes ? ` (${m5FormatGiB(attr.unattributedGpuBytes)})` : '';
    return {
      html: `<div class="m5-host-attribution is-warn"><span aria-hidden="true">▲</span> GPU in use with no resident models${esc(suffix)}</div>`,
      warn: true,
    };
  }
  if (attr.exceedsBaseline === true) {
    return {
      html: `<div class="m5-host-attribution is-warn"><span aria-hidden="true">▲</span> Unaccounted GPU: ${esc(m5FormatGiB(attr.unattributedGpuBytes))} (exceeds baseline)</div>`,
      warn: true,
    };
  }
  if (typeof attr.residentPeakBytes === 'number' && Number.isFinite(attr.residentPeakBytes) && attr.residentPeakBytes > 0) {
    return {
      html: `<div class="m5-host-attribution is-ok"><span aria-hidden="true">●</span> Within resident estimate (peak ${esc(m5FormatGiB(attr.residentPeakBytes))})</div>`,
      warn: false,
    };
  }
  return { html: '', warn: false };
}

function m5RenderResidentStrip(residency, now) {
  if (!residency || !Array.isArray(residency.models)) return '';
  if (residency.models.length === 0) {
    return `<div class="m5-resident">
        <div class="m5-resident-head">
          <span class="m5-host-label">Resident models</span>
          <span class="m5-resident-empty">No models resident</span>
        </div>
      </div>`;
  }
  const items = residency.models.map((m) => {
    const state = (m && typeof m.state === 'string' && m.state) ? m.state : 'unknown';
    const isErr = state === 'error' || state === 'failed';
    const isReady = state === 'ready';
    const tone = isErr ? 'is-crit' : (isReady ? 'is-ok' : 'is-warn');
    const glyph = isErr ? '■' : (isReady ? '●' : '▲');
    const metaParts = [state];
    if (m && typeof m.activityState === 'string' && m.activityState) {
      const countSuffix = typeof m.activeCount === 'number' && Number.isFinite(m.activeCount) && m.activeCount > 0
        ? ` (${Math.floor(m.activeCount)})`
        : '';
      metaParts.push(`${m.activityState}${countSuffix}`);
    }
    const ttlLabel = m5FormatTtl(m && m.ttl);
    if (ttlLabel) metaParts.push(`TTL ${ttlLabel}`);
    const lastUseLabel = m5FormatAgeFromMs(m && m.lastUseTs, now);
    if (lastUseLabel) metaParts.push(`used ${lastUseLabel}`);
    return `<li class="m5-resident-item">
        <span class="m5-resident-name"><span class="m5-resident-glyph ${tone}" aria-hidden="true">${glyph}</span>${esc(m && m.model)}</span>
        <span class="m5-resident-meta">${esc(metaParts.join(' · '))}</span>
      </li>`;
  }).join('');
  return `<div class="m5-resident">
      <div class="m5-resident-head">
        <span class="m5-host-label">Resident models</span>
        <span class="m5-resident-count">${residency.models.length} loaded</span>
      </div>
      <ul class="m5-resident-list">${items}</ul>
    </div>`;
}

function m5HostMemoryCard(host, residency = null, now = Date.now()) {
  const hostName = (host && host.host) || 'm5';
  const residentStrip = m5RenderResidentStrip(residency, now);
  if (!host || !host.hasPush) {
    return `<div class="m5-host-head">
        <h3>Host memory &amp; GPU</h3>
        <span class="m5-host-pill is-stale"><span aria-hidden="true">?</span> No telemetry</span>
      </div>
      <div class="m5-note">No fleet metrics received yet for <code>${esc(hostName)}</code>.</div>
      ${residentStrip}`;
  }

  const stale = host.stale === true;
  const ageLabel = host.ageLabel || 'just now';
  const freshnessPill = stale
    ? `<span class="m5-host-pill is-warn"><span aria-hidden="true">▲</span> Stale · ${esc(ageLabel)}</span>`
    : `<span class="m5-host-pill is-ok"><span aria-hidden="true">●</span> Live · ${esc(ageLabel)}</span>`;

  const hasCpu = typeof host.cpu_pct === 'number' && Number.isFinite(host.cpu_pct);
  const cpuVal = hasCpu ? `${host.cpu_pct.toFixed(1)}%` : '—';
  const loadParts = [host.load_1, host.load_5, host.load_15]
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .map((v) => v.toFixed(2));
  const cpuMetaParts = [];
  if (loadParts.length) cpuMetaParts.push(`load ${loadParts.join(' · ')}`);
  if (typeof host.temp_cpu_c === 'number' && Number.isFinite(host.temp_cpu_c)) {
    cpuMetaParts.push(`${host.temp_cpu_c.toFixed(1)}°C`);
  }
  const cpuMeta = cpuMetaParts.length ? cpuMetaParts.join(' · ') : 'No load/temp reported';

  const hasRam = typeof host.ram_used_mb === 'number' && Number.isFinite(host.ram_used_mb)
    && typeof host.ram_total_mb === 'number' && Number.isFinite(host.ram_total_mb) && host.ram_total_mb > 0;
  const ramPct = typeof host.ram_used_pct === 'number' && Number.isFinite(host.ram_used_pct)
    ? Math.max(0, Math.min(100, host.ram_used_pct))
    : (hasRam ? Math.max(0, Math.min(100, (host.ram_used_mb / host.ram_total_mb) * 100)) : null);
  const ramVal = hasRam
    ? `${m5FormatGiB(host.ram_used_mb * 1024 * 1024)} / ${m5FormatGiB(host.ram_total_mb * 1024 * 1024)}`
    : (ramPct != null ? `${ramPct.toFixed(1)}%` : '—');
  const ramMetaParts = [];
  if (typeof host.mem_available_bytes === 'number' && Number.isFinite(host.mem_available_bytes) && host.mem_available_bytes >= 0) {
    ramMetaParts.push(`${m5FormatGiB(host.mem_available_bytes)} available`);
  }
  if (typeof host.cma_free_bytes === 'number' && Number.isFinite(host.cma_free_bytes) && host.cma_free_bytes >= 0) {
    ramMetaParts.push(`CMA ${m5FormatGiB(host.cma_free_bytes)} free`);
  }
  const ramBar = ramPct != null
    ? `<div class="m5-mem-track" role="progressbar" aria-label="Host RAM usage" aria-valuenow="${ramPct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100"><span class="m5-mem-fill ${m5PctTone(ramPct)}" style="width:${ramPct.toFixed(1)}%"></span></div>`
    : '';
  const ramMeta = ramMetaParts.length
    ? ramMetaParts.join(' · ')
    : (ramPct != null ? `${ramPct.toFixed(1)}% used` : 'No RAM telemetry reported');

  const hasGpu = typeof host.gpu_mem_used_bytes === 'number' && Number.isFinite(host.gpu_mem_used_bytes) && host.gpu_mem_used_bytes >= 0
    && typeof host.gpu_mem_total_bytes === 'number' && Number.isFinite(host.gpu_mem_total_bytes) && host.gpu_mem_total_bytes > 0;
  const gpuPct = hasGpu ? Math.max(0, Math.min(100, (host.gpu_mem_used_bytes / host.gpu_mem_total_bytes) * 100)) : null;
  const gpuVal = hasGpu ? `${m5FormatGiB(host.gpu_mem_used_bytes)} / ${m5FormatGiB(host.gpu_mem_total_bytes)}` : '—';
  const gpuBar = hasGpu
    ? `<div class="m5-mem-track" role="progressbar" aria-label="GPU GTT memory usage" aria-valuenow="${gpuPct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100"><span class="m5-mem-fill ${m5PctTone(gpuPct)}" style="width:${gpuPct.toFixed(1)}%"></span></div>`
    : '';
  const gpuMeta = hasGpu
    ? `${gpuPct.toFixed(1)}% allocated`
    : 'Not reported yet — update M5 fleet agent';
  const gpuAttr = m5RenderGpuAttribution(residency);

  const hasOom = typeof host.oom_kill_count === 'number' && Number.isFinite(host.oom_kill_count) && host.oom_kill_count >= 0;
  const oomCount = hasOom ? Math.floor(host.oom_kill_count) : null;
  const oomAlert = hasOom && oomCount > 0;
  const oomVal = hasOom
    ? (oomAlert ? `▲ ${oomCount}` : `${oomCount}`)
    : '—';
  const oomMeta = hasOom
    ? (oomAlert ? `${oomCount === 1 ? '1 OOM kill' : `${oomCount} OOM kills`} since boot` : 'No OOM kills since boot')
    : 'Not reported yet';

  const gpuMissingNote = (!hasGpu || !hasOom)
    ? `<div class="m5-note m5-host-missing">Extended GPU/OOM counters are not present in the latest push from <code>${esc(hostName)}</code>.</div>`
    : '';
  const footer = host.receivedAt
    ? `<div class="m5-usage-foot">Fleet telemetry from <code>${esc(hostName)}</code> · updated ${esc(ageLabel)}</div>`
    : '';

  return `<div class="m5-host-head">
      <h3>Host memory &amp; GPU</h3>
      ${freshnessPill}
    </div>
    <div class="m5-host-grid">
      <div class="m5-host-metric">
        <div class="m5-host-label">CPU</div>
        <div class="m5-host-value">${esc(cpuVal)}</div>
        <div class="m5-host-meta">${esc(cpuMeta)}</div>
      </div>
      <div class="m5-host-metric">
        <div class="m5-host-label">Host RAM</div>
        <div class="m5-host-value">${esc(ramVal)}</div>
        ${ramBar}
        <div class="m5-host-meta">${esc(ramMeta)}</div>
      </div>
      <div class="m5-host-metric${gpuAttr.warn ? ' is-gpu-warn' : ''}">
        <div class="m5-host-label">GPU GTT</div>
        <div class="m5-host-value">${esc(gpuVal)}</div>
        ${gpuBar}
        <div class="m5-host-meta">${esc(gpuMeta)}</div>
        ${gpuAttr.html}
      </div>
      <div class="m5-host-metric${oomAlert ? ' is-oom-crit' : ''}">
        <div class="m5-host-label">OOM kills</div>
        <div class="m5-host-value${oomAlert ? ' is-crit' : (hasOom ? ' is-ok' : '')}">${esc(oomVal)}</div>
        <div class="m5-host-meta">${esc(oomMeta)}</div>
      </div>
    </div>
    ${residentStrip}
    ${gpuMissingNote}
    ${footer}`;
}

const M5_VISIBLE_SERVICES = 20;

function m5FormatServiceMem(bytes) {
  if (bytes == null || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) {
    const mib = bytes / (1024 ** 2);
    return `${mib.toFixed(mib >= 100 ? 0 : 1)} MiB`;
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${Math.floor(bytes)} B`;
}

function m5FormatServiceUptime(startedAt, now = Date.now()) {
  if (typeof startedAt !== 'string' || !startedAt) return '—';
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return '—';
  const diffS = Math.max(0, Math.floor((now - startMs) / 1000));
  if (diffS < 60) return `${diffS}s`;
  return formatUptime(diffS);
}

function m5ServiceStateBadge(svc, restartThreshold) {
  const state = (svc && typeof svc.state === 'string' && svc.state) ? svc.state : 'unknown';
  const sub = (svc && typeof svc.sub_state === 'string' && svc.sub_state) ? svc.sub_state : null;
  const restarts = (svc && typeof svc.restarts === 'number' && Number.isFinite(svc.restarts)) ? svc.restarts : 0;

  if (state === 'failed' || sub === 'failed') {
    return { cls: 'is-crit', rowCls: 'is-row-crit', glyph: '■', label: 'failed' };
  }
  if (sub === 'auto-restart' || restarts >= restartThreshold) {
    const label = sub === 'auto-restart' ? 'restarting' : `${state} (loop)`;
    return { cls: 'is-warn', rowCls: 'is-row-warn', glyph: '▲', label };
  }
  if (state === 'active') {
    return { cls: 'is-ok', rowCls: '', glyph: '●', label: sub || 'active' };
  }
  if (state === 'activating' || state === 'reloading' || state === 'deactivating') {
    return { cls: 'is-warn', rowCls: 'is-row-warn', glyph: '▲', label: state };
  }
  return { cls: 'is-muted', rowCls: '', glyph: '○', label: state };
}

function m5RenderServiceRows(items, restartThreshold, now) {
  return items.map((s) => {
    const badge = m5ServiceStateBadge(s, restartThreshold);
    const scopeLabel = s.scope === 'user' ? 'usr' : 'sys';
    const restarts = typeof s.restarts === 'number' && Number.isFinite(s.restarts) ? Math.floor(s.restarts) : 0;
    const restartsCls = restarts >= restartThreshold ? 'is-crit' : (restarts > 0 ? 'is-warn' : '');
    const restartsText = restarts >= restartThreshold ? `▲ ${restarts}` : String(restarts);
    return `<tr class="m5-svc-row${badge.rowCls ? ` ${badge.rowCls}` : ''}">
      <td class="m5-svc-unit">${esc(s.unit)}</td>
      <td class="m5-svc-scope">${esc(scopeLabel)}</td>
      <td><span class="m5-svc-state ${badge.cls}"><span aria-hidden="true">${badge.glyph}</span>${esc(badge.label)}</span></td>
      <td class="is-num">${esc(m5FormatServiceMem(s.memory_bytes))}</td>
      <td class="is-num">${esc(m5FormatServiceUptime(s.started_at, now))}</td>
      <td class="is-num m5-svc-restarts${restartsCls ? ` ${restartsCls}` : ''}">${esc(restartsText)}</td>
    </tr>`;
  }).join('');
}

function m5ServicesCard(snapshot, now = Date.now()) {
  const hostName = (snapshot && snapshot.host) || 'm5';
  const threshold = (snapshot && Number.isFinite(snapshot.restartLoopThreshold))
    ? snapshot.restartLoopThreshold
    : 5;
  const unproxied = (snapshot && Array.isArray(snapshot.unproxiedModelServers))
    ? snapshot.unproxiedModelServers
    : [];
  const unproxiedBanner = unproxied.length > 0
    ? (() => {
      const items = unproxied.map((u) => {
        const meta = [];
        if (u.unit) meta.push(u.unit);
        if (u.memory_bytes != null) meta.push(m5FormatServiceMem(u.memory_bytes));
        return meta.length ? `<code>${esc(u.comm)}</code> (${esc(meta.join(', '))})` : `<code>${esc(u.comm)}</code>`;
      }).join(', ');
      return `<div class="m5-svc-banner is-crit" role="alert"><span aria-hidden="true">■</span> <strong>Unproxied model server detected:</strong> ${items} — running outside the managed model proxy.</div>`;
    })()
    : '';

  if (!snapshot || !snapshot.hasPush) {
    return `<div class="m5-host-head">
        <h3>Running services</h3>
        <span class="m5-host-pill is-stale"><span aria-hidden="true">?</span> No telemetry</span>
      </div>
      <div class="m5-note">Not reported yet — update M5 fleet agent (no fleet metrics received yet for <code>${esc(hostName)}</code>).</div>`;
  }

  const stale = snapshot.stale === true;
  const ageLabel = snapshot.ageLabel || 'just now';
  const freshnessPill = !snapshot.hasServices
    ? '<span class="m5-host-pill is-stale"><span aria-hidden="true">?</span> Not reported</span>'
    : (stale
      ? `<span class="m5-host-pill is-warn"><span aria-hidden="true">▲</span> Stale · ${esc(ageLabel)}</span>`
      : `<span class="m5-host-pill is-ok"><span aria-hidden="true">●</span> Live · ${esc(ageLabel)}</span>`);

  if (!snapshot.hasServices) {
    return `<div class="m5-host-head">
        <h3>Running services</h3>
        ${freshnessPill}
      </div>
      ${unproxiedBanner}
      <div class="m5-note">Not reported yet — update M5 fleet agent to collect systemd services from <code>${esc(hostName)}</code>.</div>`;
  }

  const services = Array.isArray(snapshot.services) ? snapshot.services : [];
  const activeCount = services.filter((s) => s.state === 'active').length;
  const failedServices = services.filter((s) => s.state === 'failed' || s.sub_state === 'failed');
  const loopingServices = services.filter((s) => (
    s.state !== 'failed' && s.sub_state !== 'failed'
    && (s.sub_state === 'auto-restart' || (typeof s.restarts === 'number' && s.restarts >= threshold))
  ));
  const totalMemBytes = services.reduce(
    (sum, s) => sum + (typeof s.memory_bytes === 'number' && Number.isFinite(s.memory_bytes) ? s.memory_bytes : 0),
    0
  );
  const hasAnyMem = services.some((s) => typeof s.memory_bytes === 'number' && Number.isFinite(s.memory_bytes));

  const problemBanners = [];
  if (failedServices.length > 0 || loopingServices.length > 0) {
    const isCrit = failedServices.length > 0;
    const parts = [];
    if (failedServices.length > 0) {
      parts.push(`${failedServices.length} failed (${failedServices.slice(0, 4).map((s) => `<code>${esc(s.unit)}</code>`).join(', ')}${failedServices.length > 4 ? ` +${failedServices.length - 4}` : ''})`);
    }
    if (loopingServices.length > 0) {
      parts.push(`${loopingServices.length} restart loop${loopingServices.length === 1 ? '' : 's'} (${loopingServices.slice(0, 4).map((s) => `<code>${esc(s.unit)}</code>`).join(', ')}${loopingServices.length > 4 ? ` +${loopingServices.length - 4}` : ''})`);
    }
    const glyph = isCrit ? '■' : '▲';
    const heading = isCrit ? 'Service failure detected:' : 'Service restart loop detected:';
    problemBanners.push(`<div class="m5-svc-banner${isCrit ? ' is-crit' : ''}" role="alert"><span aria-hidden="true">${glyph}</span> <strong>${heading}</strong> ${parts.join(' · ')}</div>`);
  }

  const summaryParts = [
    `<span><strong>${esc(String(activeCount))}</strong> active</span>`,
    `<span><strong>${esc(hasAnyMem ? m5FormatServiceMem(totalMemBytes) : '—')}</strong> tracked memory</span>`,
  ];
  if (failedServices.length > 0) {
    summaryParts.push(`<span class="is-crit">■ ${esc(String(failedServices.length))} failed</span>`);
  }
  if (loopingServices.length > 0) {
    summaryParts.push(`<span class="is-warn">▲ ${esc(String(loopingServices.length))} looping</span>`);
  }
  if (services.length >= 60) {
    summaryParts.push('<span>top 60 shown</span>');
  }

  const headRow = '<thead><tr><th>Unit</th><th>Scope</th><th>State</th><th class="is-num">Memory</th><th class="is-num">Uptime</th><th class="is-num">Restarts</th></tr></thead>';
  const topServices = services.slice(0, M5_VISIBLE_SERVICES);
  const restServices = services.slice(M5_VISIBLE_SERVICES);

  const tableHtml = services.length === 0
    ? '<div class="m5-note">No active or failed systemd services reported.</div>'
    : `<div class="m5-svc-table-wrap">
        <table class="m5-svc-table">
          ${headRow}
          <tbody>${m5RenderServiceRows(topServices, threshold, now)}</tbody>
        </table>
      </div>
      ${restServices.length > 0 ? `<details class="m5-svc-more">
        <summary>Show ${esc(String(restServices.length))} more service${restServices.length === 1 ? '' : 's'}</summary>
        <div class="m5-svc-table-wrap">
          <table class="m5-svc-table">
            ${headRow}
            <tbody>${m5RenderServiceRows(restServices, threshold, now)}</tbody>
          </table>
        </div>
      </details>` : ''}`;

  const footer = snapshot.receivedAt
    ? `<div class="m5-usage-foot">Systemd metadata only (no command lines or args) · fleet telemetry from <code>${esc(hostName)}</code> · updated ${esc(ageLabel)}</div>`
    : '';

  return `<div class="m5-host-head">
      <h3>Running services</h3>
      ${freshnessPill}
    </div>
    ${unproxiedBanner}
    ${problemBanners.join('')}
    <div class="m5-svc-summary">${summaryParts.join('')}</div>
    ${tableHtml}
    ${footer}`;
}

// usage: summarizeUsageMetrics() output | null; error: optional string.
// Renders aggregate totals + a per-model usage table + admission/rate-limit/outcome breakdowns.
// CONTENT-BLIND: every value comes from the gateway's aggregate /metrics (no per-user/content).
// Every dynamic value is escaped via esc(); model labels in particular are gateway-supplied.
function m5UsageCard(usage, error) {
  if (error) {
    return `<h3>Usage Metrics</h3>
      <div class="m5-note">Metrics unavailable — ${esc(error)}. The gateway may be offline or unreachable from Heimdall's host.</div>`;
  }
  if (!usage || !usage.totals || usage.totals.requests === 0) {
    return `<h3>Usage Metrics</h3>
      <div class="m5-note">No requests recorded yet — the M5 gateway's counters are empty (they reset on restart).</div>`;
  }

  // Compact number formatting: 1.2k / 3.4M, full count in the title attribute.
  function fmtNum(n) {
    if (n == null || typeof n !== 'number' || !isFinite(n)) return '—';
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}k`;
    return String(Math.round(n));
  }
  function fmtMs(sec) {
    if (sec == null || typeof sec !== 'number' || !isFinite(sec)) return '—';
    return sec >= 1 ? `${sec.toFixed(2)}s` : `${Math.round(sec * 1000)}ms`;
  }

  const t = usage.totals;
  const totalsRow = `
    <div class="m5-usage-totals">
      <div class="m5-usage-stat"><span class="m5-usage-num" title="${esc(String(t.requests))} requests">${esc(fmtNum(t.requests))}</span><span class="m5-usage-lbl">requests</span></div>
      <div class="m5-usage-stat"><span class="m5-usage-num" title="${esc(String(t.totalTokens))} tokens">${esc(fmtNum(t.totalTokens))}</span><span class="m5-usage-lbl">tokens</span></div>
      <div class="m5-usage-stat"><span class="m5-usage-num" title="${esc(String(t.promptTokens))} prompt tokens">${esc(fmtNum(t.promptTokens))}</span><span class="m5-usage-lbl">prompt</span></div>
      <div class="m5-usage-stat"><span class="m5-usage-num" title="${esc(String(t.completionTokens))} completion tokens">${esc(fmtNum(t.completionTokens))}</span><span class="m5-usage-lbl">completion</span></div>
      <div class="m5-usage-stat"><span class="m5-usage-num" title="${esc(String(t.credits))} credits">${esc(fmtNum(t.credits))}</span><span class="m5-usage-lbl">credits</span></div>
    </div>`;

  const modelRows = (Array.isArray(usage.models) ? usage.models : []).map((m) => `
    <tr>
      <td class="m5-usage-model">${esc(m.model)}</td>
      <td class="m5-usage-cell" title="${esc(String(m.requests))} requests">${esc(fmtNum(m.requests))}</td>
      <td class="m5-usage-cell" title="${esc(String(m.totalTokens))} tokens">${esc(fmtNum(m.totalTokens))}</td>
      <td class="m5-usage-cell">${esc(fmtMs(m.avgDurationSec))}</td>
      <td class="m5-usage-cell">${esc(fmtMs(m.avgTtftSec))}</td>
    </tr>`).join('');

  const modelTable = modelRows
    ? `<div class="m5-usage-table-wrap">
        <table class="m5-usage-table">
          <thead><tr><th>Model</th><th>Requests</th><th>Tokens</th><th>Avg dur</th><th>Avg TTFT</th></tr></thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>`
    : '';

  // Outcomes, rejections, rate-limits: a compact chips row (omit zeros).
  const chips = [];
  for (const o of (Array.isArray(usage.outcomes) ? usage.outcomes : [])) {
    if (o && o.count > 0 && o.outcome !== 'ok') {
      chips.push(`<span class="m5-usage-chip m5-usage-chip-warn" title="${esc(String(o.count))} ${esc(o.outcome)}">${esc(o.outcome)}: ${esc(fmtNum(o.count))}</span>`);
    }
  }
  if (usage.admissionRejections > 0) {
    chips.push(`<span class="m5-usage-chip m5-usage-chip-warn" title="${esc(String(usage.admissionRejections))} admission rejections (503)">503 busy: ${esc(fmtNum(usage.admissionRejections))}</span>`);
  }
  for (const r of (Array.isArray(usage.rateLimited) ? usage.rateLimited : [])) {
    if (r && r.count > 0) {
      chips.push(`<span class="m5-usage-chip m5-usage-chip-warn" title="${esc(String(r.count))} rate-limited (${esc(r.surface)})">429 ${esc(r.surface)}: ${esc(fmtNum(r.count))}</span>`);
    }
  }
  if (usage.inflight != null) {
    chips.push(`<span class="m5-usage-chip" title="current in-flight requests">in-flight: ${esc(String(usage.inflight))}</span>`);
  }
  const chipsRow = chips.length ? `<div class="m5-usage-chips">${chips.join('')}</div>` : '';

  return `
    <h3>Usage Metrics <span class="m5-subtitle">aggregate &amp; per-model — live from /metrics</span></h3>
    ${totalsRow}
    ${modelTable}
    ${chipsRow}
    <div class="m5-usage-foot">Content-blind aggregates (no per-user data). Counters reset on gateway restart.</div>
  `;
}

function taskBaseSlug(name) {
  // Strip timestamp prefix (YYYYMMDD-HHMMSS-) and -retry/-retry-N suffix
  const slug = String(name).replace(/^tasks\//, '');
  return slug.replace(/^\d{8}-\d{6}-/, '').replace(/-retry(-\d+)?$/, '');
}

function huginTasksCard(tasks, successRate, queueMetrics, heartbeat, timeoutCal) {
  const running = tasks.filter(t => t.status === 'running' || t.status === 'claimed');
  const allQueued = tasks.filter(t => t.status === 'pending');
  const completed = tasks.filter(t => t.status === 'completed' || t.status === 'done');
  const completedSlugs = new Set(completed.map(t => taskBaseSlug(t.name)));
  const allFailed = tasks.filter(t => (t.status === 'failed' || t.status === 'error') && !completedSlugs.has(taskBaseSlug(t.name)));
  const queued = allQueued.slice(0, 5);
  const failed = allFailed.slice(0, 5);
  const recent = completed.slice(0, 5);

  let badge = '';
  if (successRate) {
    const cls = successRate.rate >= 90 ? 'badge-green' : successRate.rate >= 70 ? 'badge-amber' : 'badge-red';
    badge = ` <span class="success-badge ${cls}" title="${successRate.completed} succeeded, ${successRate.failed} failed in ${successRate.days}d">${successRate.rate}% success, ${successRate.days}d</span>`;
  }

  // Heartbeat status row
  let heartbeatRow = '';
  if (heartbeat) {
    const statusColors = { running: 'var(--green)', stale: 'var(--amber, orange)', down: 'var(--red)', unknown: 'var(--muted)' };
    const statusLabels = { running: 'Running', stale: 'Stale', down: 'Down', unknown: 'Unknown' };
    const color = statusColors[heartbeat.status] || statusColors.unknown;
    const label = statusLabels[heartbeat.status] || 'Unknown';
    const uptimeStr = heartbeat.uptime_s != null ? formatUptime(heartbeat.uptime_s) : '—';
    const lastPoll = heartbeat.polled_at ? formatAge(heartbeat.polled_at) : 'never';
    const depth = heartbeat.queue_depth != null ? heartbeat.queue_depth : '—';
    const currentTask = heartbeat.current_task ? esc(humanizeTaskName(heartbeat.current_task)) : 'Idle';
    heartbeatRow = `<div class="heartbeat-row"><span class="heartbeat-status" style="color:${color}" title="Last poll: ${esc(lastPoll)}">● ${esc(label)}</span> <span class="heartbeat-detail">up ${esc(uptimeStr)} · poll ${esc(lastPoll)} · queue ${esc(String(depth))} · ${currentTask}</span></div>`;
  }

  // Queue metrics row
  let queueMetricsRow = '';
  const qm = queueMetrics;
  if (qm) {
    const parts = [];
    if (qm.oldestPendingAge != null) {
      const ageMin = Math.round(qm.oldestPendingAge / 60000);
      parts.push(`oldest queued: ${ageMin < 60 ? ageMin + 'm' : Math.round(ageMin / 60) + 'h'}`);
    }
    if (qm.avgCompletionTime != null) {
      const avgSec = Math.round(qm.avgCompletionTime / 1000);
      parts.push(`avg: ${avgSec < 60 ? avgSec + 's' : Math.round(avgSec / 60) + 'm'}`);
    }
    if (qm.retryCount > 0) parts.push(`${qm.retryCount} retries`);
    if (qm.stuckTasks.length > 0) parts.push(`<span style="color:var(--red)">${qm.stuckTasks.length} stuck</span>`);
    if (parts.length > 0) {
      queueMetricsRow = `<div class="task-queue-metrics">${parts.join(' · ')}</div>`;
    }
  }

  // Timeout calibration row
  let calRow = '';
  if (timeoutCal && timeoutCal.sampleSize > 0) {
    const parts = [];
    parts.push(`${timeoutCal.sampleSize} tasks`);
    if (timeoutCal.medianDurationS != null) {
      const med = timeoutCal.medianDurationS;
      parts.push(`median ${med < 60 ? med + 's' : Math.round(med / 60) + 'm'}`);
    }
    if (timeoutCal.timeoutRatio != null) {
      parts.push(`${Math.round(timeoutCal.timeoutRatio * 100)}% timeout used`);
    }
    if (timeoutCal.overUtilized > 0) {
      parts.push(`<span style="color:var(--amber, orange)">${timeoutCal.overUtilized} near-timeout</span>`);
    }
    if (timeoutCal.timedOut > 0) {
      parts.push(`<span style="color:var(--red)">${timeoutCal.timedOut} timed out</span>`);
    }
    if (timeoutCal.underUtilized > 0) {
      parts.push(`${timeoutCal.underUtilized} over-provisioned`);
    }
    calRow = `<div class="task-queue-metrics" title="Timeout calibration (${timeoutCal.days}d window)">⏱ ${parts.join(' · ')}</div>`;
  }

  return `
    <h3>Hugin Tasks${badge}</h3>
    ${heartbeatRow}
    ${queueMetricsRow}
    ${calRow}
    ${running.length > 0 ? running.map(t => {
      let durationStr = t.runtime ? `(${esc(t.runtime)})` : '';
      if (!durationStr && t.updated_at) {
        const ageMs = Date.now() - new Date(t.updated_at).getTime();
        if (ageMs > 60000) durationStr = `(${esc(formatAge(t.updated_at))})`;
      }
      return `<div class="task-running" title="${esc(t.name)}">● Running: ${esc(humanizeTaskName(t.name))} ${durationStr}</div>`;
    }).join('') : '<div class="task-idle">No tasks running</div>'}
    ${queued.length > 0 ? `
      <div class="task-queue-header">Queued (${esc(String(allQueued.length))}):</div>
      <div class="task-queue-list">${queued.map(t => `<div class="task-queued" title="${esc(t.name)}">○ ${esc(humanizeTaskName(t.name))}</div>`).join('')}</div>
    ` : ''}
    ${failed.length > 0 ? `
      <div class="task-failed-header">Failed (${esc(String(allFailed.length))}):</div>
      <div class="task-failed-list">${failed.map(t => `<div class="task-failed" title="${esc(t.name)}"><span class="task-failed-icon">✗</span> ${esc(humanizeTaskName(t.name))}${t.failureReason ? ` <span class="task-failure-reason">— ${esc(t.failureReason)}</span>` : ''}</div>`).join('')}</div>
    ` : ''}
    <div class="task-summary">Completed: ${esc(String(completed.length))} recent</div>
    ${recent.length > 0 ? `<div class="task-recent">Recent: ${recent.map(t => `<span title="${esc(t.name)}">${esc(humanizeTaskName(t.name))} ✓</span>`).join(', ')}</div>` : ''}
  `;
}

function taskHistoryCard(tasks, page = 1) {
  const terminal = tasks.filter(t =>
    ['completed', 'done', 'failed', 'error'].includes(t.status)
  );

  if (terminal.length === 0) {
    return '<h3>Task History</h3><div class="task-idle">No completed tasks</div>';
  }

  const PAGE_SIZE = 20;
  const totalPages = Math.ceil(terminal.length / PAGE_SIZE);
  // Clamp page to valid range
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const start = (currentPage - 1) * PAGE_SIZE;
  const pageItems = terminal.slice(start, start + PAGE_SIZE);

  const rows = pageItems.map(t => {
    const ok = t.status === 'completed' || t.status === 'done';
    const icon = ok ? '<span class="task-hist-ok">✓</span>' : '<span class="task-hist-fail">✗</span>';
    const date = t.updated_at
      ? new Date(t.updated_at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' })
      : '—';
    const time = t.updated_at
      ? new Date(t.updated_at).toLocaleTimeString('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit' })
      : '';
    const runtime = t.runtime ? esc(t.runtime) : '—';
    const reason = !ok && t.failureReason ? ` <span class="task-failure-reason">— ${esc(t.failureReason)}</span>` : '';

    return `<tr class="task-hist-row ${ok ? '' : 'task-hist-row-fail'}">
      <td class="task-hist-icon">${icon}</td>
      <td class="task-hist-name" title="${esc(t.name)}">${esc(humanizeTaskName(t.name))}${reason}</td>
      <td class="task-hist-date" title="${esc(t.updated_at || '')}">${esc(date)} ${esc(time)}</td>
      <td class="task-hist-runtime">${runtime}</td>
    </tr>`;
  }).join('');

  const prevDisabled = currentPage <= 1;
  const nextDisabled = currentPage >= totalPages;
  const pagination = `
    <div style="display:flex;align-items:center;gap:0.75rem;margin-top:0.5rem;font-size:0.85rem;">
      <button
        ${prevDisabled ? 'disabled' : ''}
        hx-get="/api/card/task-history?page=${currentPage - 1}"
        hx-target="closest .card"
        hx-swap="innerHTML"
        style="padding:0.2rem 0.6rem;cursor:${prevDisabled ? 'default' : 'pointer'};opacity:${prevDisabled ? '0.4' : '1'};"
      >← Prev</button>
      <span style="color:var(--text-muted,#888);">Page ${currentPage} of ${totalPages}</span>
      <button
        ${nextDisabled ? 'disabled' : ''}
        hx-get="/api/card/task-history?page=${currentPage + 1}"
        hx-target="closest .card"
        hx-swap="innerHTML"
        style="padding:0.2rem 0.6rem;cursor:${nextDisabled ? 'default' : 'pointer'};opacity:${nextDisabled ? '0.4' : '1'};"
      >Next →</button>
    </div>
  `;

  return `
    <h3>Task History <span class="task-hist-count">(${terminal.length})</span></h3>
    <table class="task-hist-table">
      <thead><tr>
        <th></th><th>Task</th><th>Date</th><th>Runtime</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${pagination}
  `;
}

function consolidationHealthCard(health, synthesizedCount) {
  if (!health) {
    return `<h3>Memory Consolidation</h3>
    <div class="consolidation-health">
      <div class="consolidation-status status-off">Unavailable</div>
    </div>`;
  }
  const statusClass = health.available ? 'status-ok' : 'status-off';
  const statusLabel = health.available ? 'Running' : 'Disabled';
  const dot = health.available
    ? '<span class="status-dot online">●</span>'
    : '<span class="status-dot offline">●</span>';
  return `<h3>Memory Consolidation</h3>
    <div class="consolidation-health">
      <div class="consolidation-status ${statusClass}">${dot} ${esc(statusLabel)}</div>
      ${synthesizedCount != null
        ? `<div class="consolidation-stat">${esc(String(synthesizedCount))} namespace${synthesizedCount !== 1 ? 's' : ''} synthesized</div>`
        : ''}
    </div>`;
}

function lifecycleBadge(lifecycle) {
  const config = {
    active: { cls: 'proj-active', label: 'Active' },
    maintenance: { cls: 'proj-maintenance', label: 'Maintenance' },
    stopped: { cls: 'proj-stopped', label: 'Stopped' },
    completed: { cls: 'proj-completed', label: 'Completed' },
    archived: { cls: 'proj-archived', label: 'Archived' },
  };
  const c = config[lifecycle] || config.active;
  return `<span class="lifecycle-badge ${c.cls}">${lifecycle === 'completed' ? '✓ ' : ''}${c.label}</span>`;
}

function isStale(updatedAt) {
  if (!updatedAt) return false;
  const diff = Date.now() - new Date(updatedAt).getTime();
  return diff > 14 * 24 * 60 * 60 * 1000; // 14 days
}

function titleFromSlug(slug) {
  if (!slug) return '';
  return slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function formatMarkdownContent(text) {
  if (!text) return '';
  // Convert markdown bullet lists to HTML, escape the rest
  const lines = text.split('\n');
  let inList = false;
  let html = '';
  for (const line of lines) {
    const bulletMatch = line.match(/^(\s*)[-*]\s+(.*)/);
    if (bulletMatch) {
      if (!inList) { html += '<ul class="proj-list">'; inList = true; }
      html += `<li>${esc(bulletMatch[2])}</li>`;
    } else {
      if (inList) { html += '</ul>'; inList = false; }
      if (line.trim()) html += `<p>${esc(line.trim())}</p>`;
    }
  }
  if (inList) html += '</ul>';
  return html;
}

function projectCard(project) {
  const age = formatAge(project.updatedAt);
  const stale = isStale(project.updatedAt) && project.lifecycle === 'active';
  const blockersText = (project.sections && project.sections['Blockers']) || '';
  const hasBlockers = blockersText.length > 0 && !/^[-*\s]*none\.?\s*$/i.test(blockersText);
  const cardClasses = ['proj-card', 'proj-card--compact'];
  if (hasBlockers) cardClasses.push('proj-card--blocked');
  if (project.needsAttention) cardClasses.push('proj-card--attention');

  const attentionBadge = project.needsAttention
    ? '<span class="attention-badge">Needs Attention</span>'
    : '';
  const staleBadge = stale ? '<span class="stale-badge">Stale</span>' : '';
  const blockerBadge = hasBlockers
    ? '<span class="blocker-badge" title="Has blockers">⚠ blocked</span>'
    : '';

  // Tagline: first line of Vision, or fallback to first line of summary
  let taglineText = '';
  if (project.sections && project.sections['Vision']) {
    taglineText = project.sections['Vision'].split('\n')[0];
  } else if (project.summary) {
    const firstLine = project.summary.split('\n').map(l => l.trim()).find(l => l.length > 0);
    if (firstLine) taglineText = firstLine.replace(/^#+\s*/, '').slice(0, 160);
  }
  const tagline = taglineText
    ? `<div class="proj-vision">${esc(taglineText)}</div>`
    : '';

  // Verbose body pieces (shown when card is expanded)
  const currentWork = project.sections && project.sections['Current Work']
    ? `<div class="proj-current-work">${formatMarkdownContent(project.sections['Current Work'])}</div>`
    : '';

  const blockers = hasBlockers
    ? `<div class="proj-blockers"><div class="proj-blockers-label">Blockers</div>${formatMarkdownContent(project.sections['Blockers'])}</div>`
    : '';

  const nextSteps = project.sections && project.sections['Next Steps']
    ? `<details class="proj-collapsible"><summary class="proj-collapsible-toggle">Next Steps</summary><div class="proj-collapsible-body">${formatMarkdownContent(project.sections['Next Steps'])}</div></details>`
    : '';

  const roadmap = project.sections && project.sections['Roadmap']
    ? `<details class="proj-collapsible"><summary class="proj-collapsible-toggle">Roadmap</summary><div class="proj-collapsible-body">${formatMarkdownContent(project.sections['Roadmap'])}</div></details>`
    : '';

  const synthesis = project.synthesis
    ? (() => {
        const synthAge = formatAge(project.synthesis.updatedAt);
        const synthStale = project.updatedAt && project.synthesis.updatedAt
          && new Date(project.synthesis.updatedAt) < new Date(new Date(project.updatedAt).getTime() - 24 * 60 * 60 * 1000);
        const synthStaleBadge = synthStale ? ' <span class="stale-badge">Stale</span>' : '';

        const synthSections = project.synthesis.sections || {};
        const keyDecisions = synthSections['Key Decisions']
          ? `<div class="synth-decisions">${formatMarkdownContent(synthSections['Key Decisions'])}</div>`
          : '';
        const synthCurrentWork = synthSections['Current Work']
          ? `<div class="synth-current-work">${formatMarkdownContent(synthSections['Current Work'])}</div>`
          : '';

        const content = project.synthesis.content || '';
        const synthBody = keyDecisions || synthCurrentWork
          ? keyDecisions + synthCurrentWork
          : `<div class="synth-summary">${formatMarkdownContent(content.slice(0, 400) + (content.length > 400 ? '…' : ''))}</div>`;

        return `<details class="proj-collapsible synth-section">
          <summary class="proj-collapsible-toggle">
            AI Synthesis <span class="synth-age">${esc(synthAge)}</span>${synthStaleBadge}
          </summary>
          <div class="proj-collapsible-body">
            ${synthBody}
          </div>
        </details>`;
      })()
    : '';

  const connections = project.crossReferences && project.crossReferences.length > 0
    ? `<div class="proj-connections">
        <span class="connections-label">Connections:</span>
        ${project.crossReferences.map(ref => {
          const target = (ref.target_namespace || '').replace(/^(projects|people|decisions)\//, '');
          const typeIcon = ref.reference_type === 'depends_on' ? '→'
            : ref.reference_type === 'blocks' ? '⊘'
            : ref.reference_type === 'feeds_into' ? '↗'
            : ref.reference_type === 'supersedes' ? '↦'
            : '↔';
          return `<span class="connection-chip" title="${esc(ref.context || ref.reference_type)}">${typeIcon} ${esc(titleFromSlug(target))}</span>`;
        }).join(' ')}
      </div>`
    : '';

  let body = currentWork + blockers + nextSteps + roadmap + synthesis + connections;
  // Fallback if no structured sections and no synthesis at all
  if (!body && !taglineText) {
    const summary = (project.summary || '').split('\n').slice(0, 3).join('\n').slice(0, 300);
    body = `<div class="proj-summary">${esc(summary)}${project.summary && project.summary.length > 300 ? '…' : ''}</div>`;
  }

  const hasExpandableBody = body.trim().length > 0;
  const slugAttr = project.slug ? ` data-proj-slug="${esc(project.slug)}"` : '';

  // Milestone chip on the compact card
  const nextMs = project.nextMilestone ? milestoneChip(project.nextMilestone) : '';
  const achievedMs = project.achievedMilestones ? achievedMilestonesList(project.achievedMilestones) : '';
  // Append achieved milestones to body
  if (achievedMs) body += achievedMs;

  // Header is the clickable summary; tagline lives inside it so it stays visible when collapsed
  const headerInner = `
        <div class="proj-card-header">
          <span class="proj-lifecycle-dot proj-${esc(project.lifecycle || 'active')}" title="${esc(project.lifecycle || 'active')}"></span>
          <span class="proj-name">${esc(project.name)}</span>
          ${blockerBadge}${attentionBadge}${staleBadge}
          ${nextMs}
          <span class="proj-updated" title="${esc(project.updatedAt || '')}">${esc(age)}</span>
        </div>
        ${tagline}`;

  if (!hasExpandableBody) {
    return `
    <div class="${cardClasses.join(' ')}"${slugAttr}>
      ${headerInner}
    </div>`;
  }

  return `
    <details class="${cardClasses.join(' ')}"${slugAttr}>
      <summary class="proj-card-summary">${headerInner}
      </summary>
      <div class="proj-card-body">${body}</div>
    </details>`;
}

function milestoneChip(milestone) {
  if (!milestone) return '';
  const dateStr = milestone.date || 'TBD';
  return `<span class="proj-milestone-chip" title="${esc(milestone.label)}">→ ${esc(dateStr)}: ${esc(milestone.label)}</span>`;
}

function achievedMilestonesList(milestones) {
  if (!milestones || milestones.length === 0) return '';
  return `<details class="proj-collapsible">
    <summary class="proj-collapsible-toggle">Achieved (${milestones.length})</summary>
    <div class="proj-collapsible-body">
      <ul class="proj-list">${milestones.map(m =>
        `<li><span class="proj-milestone-date">${esc(m.date || 'TBD')}</span> ${esc(m.label)}</li>`
      ).join('')}</ul>
    </div>
  </details>`;
}

function projectTreeCard(group) {
  const root = group.root;
  const childCount = group.children.length;
  const blockedChildren = group.children.filter(c => {
    const bt = (c.sections && c.sections['Blockers']) || '';
    return bt.length > 0 && !/^[-*\s]*none\.?\s*$/i.test(bt);
  }).length;
  const childrenAge = group.children.length > 0
    ? formatAge(group.children.reduce((latest, c) =>
        new Date(c.updatedAt || 0) > new Date(latest) ? c.updatedAt : latest, group.children[0].updatedAt))
    : '';

  const roadmapBtn = group.roadmapUrl
    ? `<a class="proj-roadmap-btn" href="${esc(group.roadmapUrl)}" target="_blank" rel="noopener" title="Open roadmap">→ Roadmap</a>`
    : '';

  const rootMilestone = root.nextMilestone ? milestoneChip(root.nextMilestone) : '';

  const rootTagline = root.sections && root.sections['Vision']
    ? `<div class="proj-vision">${esc(root.sections['Vision'].split('\n')[0])}</div>`
    : '';

  const childrenHtml = group.children.map(c => projectCard(c)).join('');

  return `
    <div class="proj-tree">
      <details class="proj-card proj-card--compact proj-card--tree-root" data-proj-slug="${esc(root.slug)}" open>
        <summary class="proj-card-summary">
          <div class="proj-card-header">
            <span class="proj-lifecycle-dot proj-${esc(root.lifecycle || 'active')}" title="${esc(root.lifecycle || 'active')}"></span>
            <span class="proj-name">${esc(root.name || group.label)}</span>
            ${blockedChildren > 0 ? `<span class="blocker-badge">⚠ ${blockedChildren} blocked</span>` : ''}
            ${roadmapBtn}
            <span class="proj-updated" title="${esc(root.updatedAt || '')}">${esc(formatAge(root.updatedAt))}</span>
          </div>
          ${rootTagline}
          <div class="proj-tree-meta">
            <span class="proj-tree-count">${childCount} sub-projects</span>
            ${childrenAge ? `<span class="proj-tree-child-age">latest activity ${esc(childrenAge)}</span>` : ''}
            ${rootMilestone}
          </div>
        </summary>
        <div class="proj-card-body">
          <div class="proj-subtree">${childrenHtml}</div>
        </div>
      </details>
    </div>`;
}

function categoryCard(group) {
  const memberCount = group.members.length;
  const membersHtml = group.members.map(m => projectCard(m)).join('');
  const emptyMsg = memberCount === 0 ? '<div class="proj-empty-category">No projects yet</div>' : '';

  return `
    <div class="proj-category">
      <details class="proj-card proj-card--compact proj-card--category" data-proj-slug="cat-${esc(group.id)}">
        <summary class="proj-card-summary">
          <div class="proj-card-header">
            <span class="proj-category-icon">◆</span>
            <span class="proj-name">${esc(group.label)}</span>
            <span class="proj-tree-count">${memberCount}</span>
            ${memberCount > 0 ? `<span class="proj-updated">${esc(formatAge(group.members[0]?.updatedAt))}</span>` : ''}
          </div>
          ${group.tagline ? `<div class="proj-vision">${esc(group.tagline)}</div>` : ''}
        </summary>
        <div class="proj-card-body">
          <div class="proj-subtree">${membersHtml}${emptyMsg}</div>
        </div>
      </details>
    </div>`;
}

function projectsListCard(projects, tree) {
  if (!projects || projects.length === 0) {
    return '<div class="proj-page-header"><h2>Projects</h2></div><div class="proj-empty">No projects found in Munin</div>';
  }

  // Stats bar
  const activeCount = projects.filter(p => p.lifecycle === 'active').length;
  const attentionCount = projects.filter(p => p.needsAttention).length;
  const blockerCount = projects.filter(p => {
    const bt = (p.sections && p.sections['Blockers']) || '';
    return bt.length > 0 && !/^[-*\s]*none\.?\s*$/i.test(bt);
  }).length;
  const archivedCount = projects.filter(p => p.lifecycle === 'archived').length;

  let html = `<div class="proj-page-header">
    <h2>Projects</h2>
    <div class="proj-stats">
      <span class="proj-stat">${projects.length} total</span>
      <span class="proj-stat proj-stat--active">${activeCount} active</span>
      ${blockerCount > 0 ? `<span class="proj-stat proj-stat--blocked">${blockerCount} blocked</span>` : ''}
      ${attentionCount > 0 ? `<span class="proj-stat proj-stat--attention">${attentionCount} need attention</span>` : ''}
      ${archivedCount > 0 ? `<span class="proj-stat">${archivedCount} archived</span>` : ''}
    </div>
  </div>`;

  // If we have a tree, render hierarchically
  if (tree && tree.groups && tree.groups.length > 0) {
    // Render groups
    for (const g of tree.groups) {
      if (g.kind === 'project-tree') {
        html += projectTreeCard(g);
      } else if (g.kind === 'category') {
        html += categoryCard(g);
      }
    }

    // Uncategorized projects
    if (tree.uncategorized && tree.uncategorized.length > 0) {
      html += `
        <details class="proj-group proj-group--uncategorized" open>
          <summary class="proj-group-header">
            <span class="proj-group-label">${esc(tree.uncategorizedLabel || 'Other Projects')}</span>
            <span class="proj-group-count">${tree.uncategorized.length}</span>
          </summary>
          <div class="proj-group-body">
            ${tree.uncategorized.map(p => projectCard(p)).join('')}
          </div>
        </details>`;
    }

    // Archived
    if (tree.archived && tree.archived.length > 0) {
      html += `
        <details class="proj-group proj-group--archived">
          <summary class="proj-group-header">
            <span class="proj-group-label">Archived</span>
            <span class="proj-group-count">${tree.archived.length}</span>
          </summary>
          <div class="proj-group-body proj-archived-list">
            ${tree.archived.map(p => `
              <div class="proj-archived-row">
                <span class="proj-name-sm">${esc(p.name)}</span>
                ${lifecycleBadge(p.lifecycle)}
                <span class="proj-updated-sm">${esc(formatAge(p.updatedAt))}</span>
              </div>
            `).join('')}
          </div>
        </details>`;
    }
  } else {
    // Fallback: flat lifecycle grouping (no layout config available)
    const groups = {
      active: { label: 'Active', projects: [], expanded: true },
      maintenance: { label: 'Maintenance', projects: [], expanded: true },
      stopped: { label: 'Stopped', projects: [], expanded: false },
      completed: { label: 'Completed', projects: [], expanded: false },
      archived: { label: 'Archived', projects: [], expanded: false },
    };
    for (const p of projects) {
      const g = groups[p.lifecycle] || groups.active;
      g.projects.push(p);
    }
    for (const g of Object.values(groups)) {
      g.projects.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    }
    for (const [key, group] of Object.entries(groups)) {
      if (group.projects.length === 0) continue;
      const detailsAttr = group.expanded ? ' open' : '';
      if (key === 'archived') {
        html += `
          <details class="proj-group proj-group--${key}"${detailsAttr}>
            <summary class="proj-group-header">
              <span class="proj-group-label">${esc(group.label)}</span>
              <span class="proj-group-count">${group.projects.length}</span>
            </summary>
            <div class="proj-group-body proj-archived-list">
              ${group.projects.map(p => `
                <div class="proj-archived-row">
                  <span class="proj-name-sm">${esc(p.name)}</span>
                  ${lifecycleBadge(p.lifecycle)}
                  <span class="proj-updated-sm">${esc(formatAge(p.updatedAt))}</span>
                </div>
              `).join('')}
            </div>
          </details>`;
      } else {
        html += `
          <details class="proj-group proj-group--${key}"${detailsAttr}>
            <summary class="proj-group-header">
              <span class="proj-group-label">${esc(group.label)}</span>
              <span class="proj-group-count">${group.projects.length}</span>
            </summary>
            <div class="proj-group-body">
              ${group.projects.map(p => projectCard(p)).join('')}
            </div>
          </details>`;
      }
    }
  }

  return html;
}

function briefingFullCard(briefing) {
  if (!briefing) {
    return `<div class="briefing-empty">No briefing available yet. Skuld generates one daily at 06:00.</div>`;
  }

  const narrative = briefing.narrative || '';
  // Simple markdown-to-HTML: headers, bold, bullets
  const html = narrative
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/(<li>.*<\/li>\n?)+/g, m => `<ul>${m}</ul>`)
    .replace(/\n{2,}/g, '</p><p>')
    .replace(/^(?!<[hul])/gm, '')
    .replace(/^<\/p><p>(<[hul])/gm, '$1');

  const generatedAt = briefing.generatedAt ? `<span class="briefing-meta-val">${esc(briefing.generatedAt)}</span>` : '—';
  const sources = briefing.sources && briefing.sources.length
    ? `<span class="briefing-meta-val">${briefing.sources.map(esc).join(', ')}</span>` : '—';
  const events = briefing.eventsToday != null ? `<span class="briefing-meta-val">${briefing.eventsToday}</span>` : '—';

  return `
    <div class="briefing-header">
      <h2>Daily Briefing — ${esc(briefing.date || 'unknown')}</h2>
      <div class="briefing-meta">
        <span class="briefing-meta-key">Generated:</span> ${generatedAt}
        <span class="briefing-meta-key">Sources:</span> ${sources}
        <span class="briefing-meta-key">Events today:</span> ${events}
      </div>
    </div>
    <div class="briefing-narrative"><p>${html}</p></div>
  `;
}

function consolidationStatusCard(detail) {
  const { health, telemetry, coverage } = detail || {};

  if (!health) {
    return `<h3>Consolidation Worker</h3>
    <div class="consolidation-health">
      <div class="consolidation-status">
        <span class="status-dot offline">●</span> Unavailable
      </div>
    </div>`;
  }

  const tripped = health.circuit_breaker_tripped;
  const hasFails = (health.failures || 0) > 0;
  const healthy = health.available && !tripped && !hasFails;

  let dotClass, labelClass, statusLabel;
  if (tripped || !health.available) {
    dotClass = 'offline';
    labelClass = 'is-crit';
    statusLabel = tripped ? 'TRIPPED' : 'Disabled';
  } else if (hasFails) {
    dotClass = 'online';
    labelClass = 'is-warn';
    statusLabel = `Failing ${health.failures}/${health.max_failures}`;
  } else {
    dotClass = 'online';
    labelClass = 'is-ok';
    statusLabel = 'Healthy';
  }

  // Telemetry: find the memory_consolidate aggregate (rows keyed by tool_name).
  let callsHtml = '';
  if (Array.isArray(telemetry)) {
    const t = telemetry.find(e => e.tool_name === 'memory_consolidate');
    if (t && t.total_calls != null) {
      callsHtml = `<div class="consolidation-stat">${esc(String(t.total_calls))} run${t.total_calls !== 1 ? 's' : ''} · avg ${esc(String(Math.round(t.avg_duration_ms || 0)))}ms</div>`;
    }
  }

  // Healthy-state enrichment: failures 0/max + last successful synthesis
  // (most-recent updated_at across the coverage entries).
  let healthyStatsHtml = '';
  if (healthy) {
    const parts = [`failures ${health.failures || 0}/${health.max_failures}`];
    let lastSynth = null;
    if (Array.isArray(coverage)) {
      for (const c of coverage) {
        if (c.lastConsolidated && (!lastSynth || c.lastConsolidated > lastSynth)) lastSynth = c.lastConsolidated;
      }
    }
    if (lastSynth) parts.push(`last synthesis ${formatAge(lastSynth)}`);
    healthyStatsHtml = `<div class="consolidation-stat">${parts.map(esc).join(' · ')}</div>`;
  }

  const errorHtml = health.last_error
    ? `<div class="consolidation-stat consol-error">Last error: ${esc(String(health.last_error).slice(0, 120))} <span style="color:var(--text-muted)">(${esc(formatAge(health.last_error_at))})</span></div>`
    : '';

  return `<h3>Consolidation Worker</h3>
    <div class="consolidation-health">
      <div class="consolidation-status">
        <span class="status-dot ${esc(dotClass)}">●</span>
        <span class="${esc(labelClass)}">${esc(statusLabel)}</span>
      </div>
      ${healthyStatsHtml}
      ${errorHtml}
      ${callsHtml}
    </div>`;
}

module.exports = {
  esc,
  humanizeTaskName,
  formatAge,
  formatAgeWithTimestamp,
  formatUptime,
  m5StatusCard,
  m5CapabilityMapCard,
  m5FindingsCard,
  m5RoutingCard,
  m5ModelsCard,
  m5SimpleModelsCard,
  m5QueueCard,
  m5OverviewCard,
  m5HostMemoryCard,
  m5ServicesCard,
  m5UsageCard,
  huginTasksCard,
  taskHistoryCard,
  consolidationHealthCard,
  consolidationStatusCard,
  projectsListCard,
  briefingFullCard,
};
