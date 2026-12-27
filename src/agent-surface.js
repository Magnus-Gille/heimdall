'use strict';

/**
 * agent-surface.js — Agent-first read surface for Heimdall.
 *
 * Exposes two machine-friendly entry points:
 *   - GET /llms.txt           — concise self-describing capability & endpoint map
 *   - GET /api/agent/brief    — single-call estate snapshot (JSON or Markdown)
 *
 * All outputs are strictly read-only, bounded, sanitized aggregates (zero
 * secrets, zero raw ticket titles, zero opaque internal ref IDs).
 */

const { registeredRepositories } = require('./render/code-health');

const MAX_ALERTS = 15;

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

/**
 * Render /llms.txt following the llms.txt convention.
 */
function renderLlmsTxt({ version = 'dev', repos = registeredRepositories() } = {}) {
  const repoNames = repos.map((r) => r.name).join(', ') || 'none';
  return `# Heimdall — Agent-First Observability Surface

> Read-only hardware telemetry, fleet liveness, service alerts, Plane ticket
> throughput, and objective Code Health metrics for the Grimnir ecosystem.
> Version: ${version}

## Recommended Single-Call Entry Point

- \`GET /api/agent/brief?format=md\` — Compact Markdown estate briefing (overall status, active alerts, per-host hardware & 24h availability, per-project Plane tickets/runrate + Code Health + deploy drift).
- \`GET /api/agent/brief?format=json\` — Same payload as strict JSON (supports \`range=6h|24h|7d|30d\`, default \`24h\`; also honors \`Accept: text/markdown\`).

## Drill-Down Endpoints (JSON, read-only)

- \`GET /api/telemetry/history?host=all|<hostname>&range=6h|24h|7d|30d[&from=<ms>&to=<ms>&points=<40..600>]\`
  Per-host CPU %, RAM %, CPU temp °C time series plus online/stale/offline availability segments and outage counts.
- \`GET /api/command/projects\`
  Unified per-project view joining Plane ticket counts/runrate, Code Health summaries, and deployment drift.
- \`GET /api/code-health?repo=<name>&days=30|90|365[&module=all|<scope>]\`
  Full objective Code Health metrics, trend \`series\`, and subjective worker evidence.
  Registered repositories: ${repoNames}
- \`GET /api/tickets\`
  Plane aggregate progress (open counts, active cycles, open modules, 12-week throughput).
- \`GET /api/alerts\`
  Currently active unresolved alerts.
- \`GET /api/events?limit=50[&category=...&severity=...]\`
  Sanitized recent system events.
- \`GET /api/health\`
  Service liveness and running commit SHA.
- \`GET /heimdall.json\`
  Self-describing service contract descriptor.

## Onboarding a Repository to Heimdall

- \`GET /docs/repo-onboarding.md\` — Complete agent-first guide for onboarding a repository (Code Health registry & \`scope_version\` bumps, \`unqualified\` unused_candidates, \`confirmed_regressions\` without git tags, rejected-artifact checks, \`POST /api/synthetic-journeys\`, and token storage).

## Access Notes

- On Tailnet: call \`http://huginmunin:3033\` directly (no interactive login required).
- Public hostname: \`https://heimdall.gille.ai\` is protected by Cloudflare Access (requires browser OTP or Cloudflare Access Service Token headers).
- All endpoints above are read-only and never expose secrets or ticket titles.
`;
}

/**
 * Pure: assemble a bounded, agent-friendly structured snapshot of the estate.
 */
function buildAgentBrief({
  version = 'dev',
  now = Date.now(),
  overallStatus = null,
  alerts = [],
  telemetry = null,
  projectCards = null,
  overviewStatus = null,
} = {}) {
  const activeAlerts = (Array.isArray(alerts) ? alerts : []).slice(0, MAX_ALERTS).map((a) => ({
    severity: a.severity || 'info',
    host: a.host || 'unknown',
    category: a.category || 'system',
    title: String(a.title || '').slice(0, 160),
    created_at: a.created_at || null,
    acknowledged: !!a.acknowledged_at,
  }));

  const hosts = (Array.isArray(telemetry?.hosts) ? telemetry.hosts : [])
    .filter((h) => h.state !== 'retired-unregistered')
    .map((h) => ({
      hostname: h.hostname,
      label: h.label || h.hostname,
      state: h.state,
      always_on: !!h.always_on,
      uptime_pct: h.availability?.uptimePct ?? null,
      outages: h.availability?.outageCount ?? 0,
      temp_cpu_c: h.latest?.temp_cpu_c ?? null,
      cpu_pct: h.latest?.cpu_pct ?? null,
      ram_used_pct: h.latest?.ram_used_pct ?? null,
      ram_used_mb: h.latest?.ram_used_mb ?? null,
      ram_total_mb: h.latest?.ram_total_mb ?? null,
      uptime_s: h.latest?.uptime_s ?? null,
      last_seen: h.latest?.lastSeen || null,
    }));

  const projects = (Array.isArray(projectCards?.projects) ? projectCards.projects : []).map((p) => ({
    id: p.id,
    name: p.name,
    repo: p.repo,
    plane: p.tickets ? {
      open: p.tickets.open,
      in_progress: p.tickets.inProgress,
      done_pct: p.tickets.pctDone,
      closed_7d: p.tickets.closed7d,
      closed_30d: p.tickets.closed30d,
      runrate_per_week: p.tickets.runratePerWeek,
      active_cycle: p.tickets.activeCycle ? {
        name: p.tickets.activeCycle.name,
        pct: p.tickets.activeCycle.pct,
        elapsed_pct: p.tickets.activeCycle.elapsedPct,
        days_left: p.tickets.activeCycle.daysLeft,
      } : null,
    } : null,
    code_health: {
      registered: !!p.codeHealth?.registered,
      measured: !!p.codeHealth?.measured,
      status: p.codeHealth?.collectionStatus || 'unregistered',
      coverage_pct: p.codeHealth?.coveragePct ?? null,
      ci_first_attempt_pct: p.codeHealth?.ciFirstAttemptPct ?? null,
      complex_above: p.codeHealth?.complexAbove ?? null,
      unused_candidates: p.codeHealth?.unusedCandidates ?? null,
      unused_candidates_graph_status: p.codeHealth?.unusedGraphStatus ?? null,
      confirmed_regressions: p.codeHealth?.confirmedRegressions ?? null,
    },
    deploy: p.deploy ? {
      state: p.deploy.state,
      behind: p.deploy.behind ?? null,
    } : null,
  }));

  const planeMeta = projectCards?.plane || {};
  const stateLabel = overallStatus?.state
    || (overviewStatus ? (overviewStatus.allHealthy ? 'healthy' : 'attention') : 'unknown');

  return {
    schema_version: '1.0',
    service: 'heimdall',
    version,
    generated_at: new Date(now).toISOString(),
    window: telemetry?.window ? {
      range: telemetry.window.range,
      resolution: telemetry.window.resolution,
      from: telemetry.window.fromIso,
      to: telemetry.window.toIso,
    } : null,
    overall: {
      state: stateLabel,
      reasons: Array.isArray(overallStatus?.reasons) ? overallStatus.reasons.slice(0, 10) : [],
      active_alert_count: Array.isArray(alerts) ? alerts.length : 0,
      fleet_online: overviewStatus?.fleetOnline ?? hosts.filter((h) => h.state === 'online').length,
      fleet_total: overviewStatus?.fleetTotal ?? hosts.length,
      services_ok: overviewStatus?.svcOk ?? null,
      services_total: overviewStatus?.svcTotal ?? null,
      services_drift: overviewStatus?.svcDrift ?? null,
    },
    alerts: activeAlerts,
    hardware: hosts,
    plane: {
      configured: !!planeMeta.configured,
      stale: !!planeMeta.stale,
      error: planeMeta.error || null,
      total_open: planeMeta.totals?.open ?? null,
      total_closed_7d: planeMeta.totals?.closed7d ?? null,
      total_closed_30d: planeMeta.totals?.closed30d ?? null,
    },
    projects,
    links: {
      llms_txt: '/llms.txt',
      telemetry_history: '/api/telemetry/history?host=all&range=24h',
      projects: '/api/command/projects',
      code_health: '/api/code-health?repo=gille-inference&days=90',
      tickets: '/api/tickets',
      alerts: '/api/alerts',
    },
  };
}

/**
 * Pure: format a buildAgentBrief() payload as compact, high-signal Markdown.
 */
function formatAgentBriefMarkdown(brief) {
  const lines = [];
  const ov = brief.overall || {};
  lines.push(`# Heimdall Estate Brief (${brief.generated_at})`);
  lines.push(`- **Version:** \`${brief.version}\` | **Overall:** \`${ov.state}\` | **Fleet:** ${ov.fleet_online}/${ov.fleet_total} online | **Active alerts:** ${ov.active_alert_count}`);
  if (ov.services_total != null) {
    lines.push(`- **Services:** ${ov.services_ok}/${ov.services_total} ok${ov.services_drift ? ` (${ov.services_drift} behind on deploy)` : ''}`);
  }
  if (ov.reasons && ov.reasons.length) {
    lines.push(`- **Attention reasons:** ${ov.reasons.join('; ')}`);
  }
  lines.push('');

  lines.push('## Active Alerts');
  if (!brief.alerts || !brief.alerts.length) {
    lines.push('None.');
  } else {
    for (const a of brief.alerts) {
      lines.push(`- [${String(a.severity).toUpperCase()}] \`${a.host}\` (${a.category}): ${a.title}${a.acknowledged ? ' *(acked)*' : ''}`);
    }
  }
  lines.push('');

  lines.push(`## Hardware (${brief.window?.range || '24h'})`);
  if (!brief.hardware || !brief.hardware.length) {
    lines.push('No active hosts.');
  } else {
    lines.push('| Host | State | Avail | Outages | Temp | CPU | RAM | Uptime |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
    for (const h of brief.hardware) {
      const avail = h.uptime_pct != null ? `${h.uptime_pct}%` : '—';
      const temp = h.temp_cpu_c != null ? `${fmtNum(h.temp_cpu_c, 1)}°C` : '—';
      const cpu = h.cpu_pct != null ? `${fmtNum(h.cpu_pct, 1)}%` : '—';
      const ram = h.ram_used_pct != null ? `${fmtNum(h.ram_used_pct, 1)}%` : '—';
      lines.push(`| ${h.hostname} | ${h.state} | ${avail} | ${h.outages} | ${temp} | ${cpu} | ${ram} | ${fmtUptime(h.uptime_s)} |`);
    }
  }
  lines.push('');

  lines.push('## Projects (Plane + Code Health + Deploy)');
  if (!brief.plane?.configured) {
    lines.push('_Plane is not configured (`PLANE_BASE_URL` / `PLANE_API_KEY` unset). Showing registered Code Health repositories._');
  } else if (brief.plane?.error) {
    lines.push(`_Plane warning: ${brief.plane.error}_`);
  }
  if (!brief.projects || !brief.projects.length) {
    lines.push('No projects available.');
  } else {
    lines.push('| ID | Repo | Open | Runrate | Coverage | CI 1st-Try | Complex | Deploy |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---|');
    for (const p of brief.projects) {
      const open = p.plane ? String(p.plane.open) : '—';
      const rr = p.plane ? `${fmtNum(p.plane.runrate_per_week, 1)}/w` : '—';
      const cov = p.code_health?.coverage_pct != null ? `${p.code_health.coverage_pct}%` : '—';
      const ci = p.code_health?.ci_first_attempt_pct != null ? `${p.code_health.ci_first_attempt_pct}%` : '—';
      const cpx = p.code_health?.complex_above != null ? String(p.code_health.complex_above) : '—';
      const dep = p.deploy ? (p.deploy.state === 'drift' && p.deploy.behind ? `drift (${p.deploy.behind})` : p.deploy.state) : '—';
      lines.push(`| ${p.id} | ${p.repo} | ${open} | ${rr} | ${cov} | ${ci} | ${cpx} | ${dep} |`);
    }
  }
  lines.push('');
  lines.push('## Drill-Down');
  lines.push('- `/llms.txt` · `/api/telemetry/history?host=all&range=24h` · `/api/command/projects` · `/api/code-health?repo=gille-inference&days=90`');
  return `${lines.join('\n')}\n`;
}

module.exports = {
  renderLlmsTxt,
  buildAgentBrief,
  formatAgentBriefMarkdown,
};
