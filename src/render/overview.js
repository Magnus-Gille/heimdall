'use strict';

/**
 * overview.js — the v2 landing page (`/`). The Shneiderman "overview" tier:
 * answer "is anything broken?" in <3s, then offer zoom into Fleet and Services.
 *
 * Composed entirely from proven v2 primitives — the fleet grid (fleet/render.js)
 * and the services grid (service-page.js) are reused verbatim, so the Overview is
 * a thin aggregator with zero duplicated rendering logic.
 */

const { pageShell } = require('./shell');
const { grid } = require('./cards');
const { statusBadge, emptyState } = require('./components');
const { glass } = require('./round-scopes');
const { esc } = require('./util');
const {
  buildMachines,
  fleetGridFragment,
  isActiveMachine,
  isMonitoredMachine,
} = require('../fleet/render');
const { aggregateCounts } = require('../fleet/liveness');
const {
  servicesGridFragment, serviceView, isActionableServiceException,
} = require('./service-page');
const { driftStateFromRow } = require('../drift-compare');

/**
 * Pure: roll fleet + services + alerts into the overview KPI view-model.
 * `machines` are already-derived fleet view-models (have `.state`); `snapshots`
 * are service snapshot rows (run through serviceView); `alertCount` is the number
 * of unresolved alerts; `alerts` (their rows, optional) adds severity and titles,
 * so a warning can read as caution and only a real fault as a fault. When supplied, `overallStatus` is the authoritative
 * database-backed status (including collector completeness/freshness).
 */
function buildOverviewStatus({ machines = [], snapshots = [], alertCount = 0, alerts = null, versions = [], overallStatus = null } = {}) {
  // `fleet_hosts` also retains retired/aliased telemetry rows for history. They
  // are rendered only as explainable historical context and never count as
  // current fleet membership in the overview KPIs.
  const activeMachines = machines.filter(isActiveMachine);
  // Grimnir's node registry owns monitoring policy. Optional nodes remain
  // visible on Fleet, but they are not part of the Overview liveness KPI and
  // cannot turn the system banner red merely because they are quiet or their
  // optional agent is on a different revision.
  const monitoredMachines = activeMachines.filter(isMonitoredMachine);
  // Keep the online KPI about liveness, not agent-version hygiene. A drifted
  // but reporting machine remains online and is counted separately in
  // `fleetDrift`; non-alertable never-seen laptops are equivalent to sleeping
  // for the aggregate strip.
  const fleetCounts = aggregateCounts(monitoredMachines.map((m) => (
    m.state === 'never-seen' && m.alertable === false ? 'sleeping' : m.state
  )));
  const fleetTotal = monitoredMachines.length;
  const fleetOnline = fleetCounts.ok;
  const fleetOffline = fleetCounts.crit; // offline (always_on machines) → crit
  const fleetStale = fleetCounts.warn;   // late telemetry — NOT the benign "sleeping" bucket
  const fleetDrift = monitoredMachines.filter((m) => m.agentVersionState === 'drift').length;

  let svcOk = 0;
  let svcWarn = 0;
  let svcDown = 0;
  const downNames = [];
  const warnNames = [];
  // "Behind" is unioned by service name across BOTH drift signals so the hero KPI
  // agrees with the Deployments section below it. Snapshot `deploy.drift` is rarely
  // populated (no descriptor self-reports it today); `service_versions.commits_behind`
  // (the git-drift collector) is the authoritative source the section also renders.
  const behindServices = new Set();
  for (const s of snapshots) {
    const v = serviceView(s);
    if (v.state === 'ok') svcOk += 1;
    // A reachable probe, a real timer last-run, or a pushed status panel is a
    // monitorable outcome. Config-only/never-run entries remain unknown.
    const monitorable = v.reachable
      || v.pushReported
      || (v.kind === 'timer' && v.timer && v.timer.lastRun);
    const actionableStale = v.state === 'stale' && isActionableServiceException(s);
    if ((monitorable && v.state === 'warn') || actionableStale) { svcWarn += 1; warnNames.push(v.name); }
    if (monitorable && v.state === 'crit') { svcDown += 1; downNames.push(v.name); }
    if (v.deploy && Number(v.deploy.drift) > 0) behindServices.add(s.service);
  }
  // Drift is counted from the explicit state, never from the raw number. The old
  // `b !== 0` test swept in the `-1` sentinel — which meant "these two values are
  // not equal", including when one of them was never a commit — so five services
  // whose drift is not measurable at all were counted as behind.
  const unmeasurable = new Set();
  for (const ver of versions) {
    const state = driftStateFromRow(ver);
    if (state === 'drift') behindServices.add(ver.service);
    else if (state === 'unknown') unmeasurable.add(ver.service);
  }
  const svcDrift = behindServices.size;
  const svcUnmeasurable = unmeasurable.size;
  const svcTotal = snapshots.length;

  const count = Number(alertCount) || 0;
  // "Healthy" = nothing genuinely broken. A sleeping laptop and config-only services
  // are expected resting states and do NOT trip the banner. Agent-version drift is
  // not an outage, but it is actionable fleet attention and must not be hidden.
  const allHealthy = fleetOffline === 0 && fleetStale === 0 && fleetDrift === 0
    && svcDown === 0 && svcWarn === 0 && count === 0
    && (!overallStatus || overallStatus.state === 'healthy');

  const nameOf = (m) => m.label || m.hostname;
  const m5 = snapshots.find((x) => x.service === 'm5-gateway');
  const m5State = m5 ? serviceView(m5).state : null;

  // Without rows or with any unrecognized severity, treat as critical (fault).
  const alertRank = (a) => {
    const sev = String((a && a.severity) || '').trim().toLowerCase();
    if (sev === 'info') return 2;
    if (sev === 'warn' || sev === 'warning') return 1;
    return 0; // critical, error, missing, or unknown → fault
  };
  const activeAlertList = Array.isArray(alerts) ? alerts.filter(Boolean) : [];
  const hasCriticalAlert = activeAlertList.some((a) => alertRank(a) === 0);
  const alertSeverity = count === 0 ? 'ok' : (activeAlertList.length && !hasCriticalAlert ? 'warn' : 'crit');
  // Show the title of the most severe active alert (prefer unacknowledged over acknowledged).
  const topAlert = activeAlertList.slice().sort((a, b) =>
    (alertRank(a) - alertRank(b)) || ((a.acknowledged ? 1 : 0) - (b.acknowledged ? 1 : 0)))[0] || null;
  const alertTitle = topAlert ? String(topAlert.title || '') : '';

  return {
    // Names behind each count, so a lamp can say what is wrong and not only how many.
    names: {
      fleetDown: monitoredMachines.filter((m) => m.state === 'offline' || (m.state === 'never-seen' && m.alertable !== false)).map(nameOf),
      fleetLate: monitoredMachines.filter((m) => m.state === 'stale' || m.agentVersionState === 'drift').map(nameOf),
      fleetAsleep: activeMachines.filter((m) => m.state === 'sleeping').map(nameOf),
      svcDown: downNames,
      svcWarn: warnNames,
      behind: [...behindServices].sort(),
    },
    m5State,
    alertSeverity,
    alertTitle,
    overallState: overallStatus ? overallStatus.state : null,
    overallReason: overallStatus && Array.isArray(overallStatus.reasons) && overallStatus.reasons[0] ? String(overallStatus.reasons[0]) : '',
    fleetOnline, fleetOffline, fleetStale, fleetDrift, fleetTotal,
    svcOk, svcWarn, svcDown, svcTotal, svcDrift,
    // A measurement gap is reported, but it is NOT an outage: it must not colour
    // a KPI or trip the "Attention needed" banner.
    svcUnmeasurable,
    alertCount: count, allHealthy,
  };
}

const LAMP = Object.freeze({
  ok: 'M3.5 8.5L6.8 11.5L12.5 5L6.8 11.5Z',
  warn: 'M8 3.5L12.8 12H3.2Z',
  crit: 'M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5',
});

/** One jewel lamp: state is carried by shape, colour and words together. */
function lamp({ state, label, detail, href, master = false }) {
  return `<a class="lamp l-${state}${master ? ' master' : ''}" href="${esc(href)}"><i><svg viewBox="0 0 16 16" aria-hidden="true"><path d="${LAMP[state]}" fill="currentColor" stroke="currentColor" stroke-width="2"/></svg></i><span><b>${esc(label)}</b><small>${esc(detail)}</small></span></a>`;
}

/** "a, b" or "a and 3 more": a lamp has room for one short line. */
function nameList(names, max = 2) {
  return names.length <= max ? names.join(', ') : `${names[0]} and ${names.length - 1} more`;
}

/** The status lamps. Used by the page render and by /api/overview/status. */
function overviewStatusFragment(status) {
  const {
    fleetOnline, fleetOffline, fleetStale, fleetDrift, fleetTotal,
    svcOk, svcWarn, svcDown, svcTotal, svcDrift, alertCount, allHealthy,
  } = status;
  const names = status.names || { fleetDown: [], fleetLate: [], fleetAsleep: [], svcDown: [], svcWarn: [], behind: [] };

  // Light only actionable problems, never the benign sleeping/config-only gap.
  const lamps = [
    {
      state: fleetOffline > 0 ? 'crit' : (fleetStale > 0 || fleetDrift > 0 ? 'warn' : 'ok'),
      label: `Fleet ${fleetOnline}/${fleetTotal} online`,
      detail: fleetOffline > 0 ? `${nameList(names.fleetDown)} offline` : names.fleetLate.length ? `${nameList(names.fleetLate)} needs a look` : names.fleetAsleep.length ? `${nameList(names.fleetAsleep)} asleep` : 'every node reporting',
      href: '/fleet',
    },
    {
      state: svcDown > 0 ? 'crit' : (svcWarn > 0 ? 'warn' : 'ok'),
      label: `Services ${svcOk}/${svcTotal}`,
      detail: svcDown > 0 ? `${nameList(names.svcDown)} down` : svcWarn > 0 ? `${nameList(names.svcWarn)} needs a look` : 'none failing',
      href: '/services',
    },
    ...(status.m5State ? [{
      state: status.m5State === 'crit' ? 'crit' : status.m5State === 'ok' ? 'ok' : 'warn',
      label: 'M5 inference',
      detail: status.m5State === 'ok' ? 'ready for inference' : status.m5State === 'crit' ? 'gateway unhealthy' : 'gateway not answering',
      href: '/services/m5-gateway',
    }] : []),
    {
      state: status.alertSeverity || (alertCount > 0 ? 'crit' : 'ok'),
      label: alertCount === 0 ? 'No alerts' : `${alertCount} active alert${alertCount === 1 ? '' : 's'}`,
      detail: alertCount === 0 ? 'nothing pending' : (status.alertTitle || 'open the list').slice(0, 30),
      href: '/alerts',
    },
    {
      state: svcDrift > 0 ? 'warn' : 'ok',
      label: svcDrift > 0 ? `Deploy drift ${svcDrift}` : 'Deploys synced',
      detail: svcDrift > 0 ? nameList(names.behind) : 'running main',
      href: '/services',
    },
  ];
  const lit = lamps.filter((l) => l.state !== 'ok');
  // computeOverallStatus() also watches collector freshness and the NAS, which have
  // no lamp of their own. Its 'degraded' is the critical state, 'attention' a warning.
  const worst = lit.some((l) => l.state === 'crit') || status.overallState === 'degraded' ? 'crit' : (allHealthy && !lit.length ? 'ok' : 'warn');
  const master = {
    state: worst, master: true, href: worst === 'ok' ? '/fleet' : '/alerts',
    label: worst === 'crit' ? 'Fault' : worst === 'warn' ? 'Caution' : 'Nominal',
    detail: worst === 'ok' ? 'All systems nominal' : (status.overallReason || lit.map((l) => l.label.toLowerCase())[0] || 'Attention needed').slice(0, 56),
  };
  return `<div class="lamps" role="status" aria-label="System status">${[master, ...lamps].map(lamp).join('')}</div>`;
}

/** Same markup before and after the refresh, so the header does not shift. */
function overviewStatusSection(status) {
  return overviewStatusFragment(status);
}

/**
 * Pure: map `service_versions` rows → compact deploy view-models for the Overview
 * Deployments section. Drift is a *warning* signal (GitHub ahead of what's running),
 * never "broken"; a row with no recorded deployed commit is "unknown" (stale), not crit.
 * Rows are ordered most-interesting-first: drifted, then unknown, then up-to-date,
 * each group alphabetical — so a glance lands on what's behind.
 */
function buildDeployRows(versions = []) {
  const rows = versions.map((v) => {
    const deployed = v.deployed_commit || null;
    const latest = v.latest_commit || null;
    const raw = Number(v.commits_behind);
    // A count exists only when it is a real, NON-NEGATIVE number. The old code
    // accepted -1 here and rendered it as drift; -1 was never a measurement.
    const hasCount = v.commits_behind != null && Number.isFinite(raw) && raw >= 0;
    const behind = hasCount ? raw : null;

    // One source of truth for the verdict (src/drift-compare.js), so the card,
    // the KPI and the alert can never disagree about what a row means.
    const drift = driftStateFromRow(v);
    const state = drift === 'drift' ? 'warn'
      : (drift === 'unknown' ? 'stale' : 'ok');

    return {
      service: v.service,
      host: v.host || null,
      deployed,
      latest,
      behind,
      state,
      drift,
      // Why we cannot answer. Shown on the card so "unknown" is diagnosable
      // rather than mysterious.
      reason: drift === 'unknown'
        ? (v.drift_reason || 'deploy drift is not measurable for this service')
        : null,
    };
  });
  const rank = { warn: 0, stale: 1, ok: 2 };
  return rows.sort((a, b) =>
    (rank[a.state] - rank[b.state])
    || a.service.localeCompare(b.service)
    || (a.host || '').localeCompare(b.host || ''));
}

/** One compact deploy card: service name + drift badge + the running→latest commits. */
function deployCard(r) {
  let badgeLabel;
  if (r.drift === 'drift') badgeLabel = r.behind > 0 ? `${r.behind} behind` : 'behind';
  else if (r.drift === 'ahead') badgeLabel = 'ahead of main';
  else if (r.drift === 'up-to-date') badgeLabel = 'up to date';
  // "not measurable" reads as an instrumentation gap; "unknown"/"no data" read
  // like a problem with the service itself, which is what misled the operator.
  else badgeLabel = 'not measurable';

  const commits = r.deployed
    ? `<div class="deploy-commits"><span class="commit">${esc(r.deployed)}</span>${
        r.latest && r.latest !== r.deployed
          ? `<span class="arrow">→</span><span class="commit">${esc(r.latest)}</span>`
          : ''
      }</div>`
    : '';
  const reason = r.reason ? `<div class="deploy-reason">${esc(r.reason)}</div>` : '';
  return `<div class="card">
    <div class="card-head">
      <span class="card-title">${esc(r.service)}</span>
      ${statusBadge(r.state, badgeLabel)}
    </div>
    ${commits}
    ${reason}
    ${r.host ? `<div class="deploy-host mono">${esc(r.host)}</div>` : ''}
  </div>`;
}

/**
 * Deployments grid fragment — used by BOTH the initial page render and the
 * /api/overview/deploys refresh endpoint, so the swapped DOM shape is identical.
 */
function deploysGridFragment(versions = [], opts = {}) {
  const rows = buildDeployRows(versions);
  if (!rows.length) {
    return grid([`<div class="card col-full">${emptyState('No deployment data yet')}</div>`]);
  }
  if (!opts.exceptionsOnly) return grid(rows.map(deployCard));

  // Default (exceptions) view: a card ONLY for what the owner can act on. The
  // rest collapses to a single quiet line — present, countable, not shouting.
  const visible = rows.filter((r) => r.state === 'warn');
  const okCount = rows.filter((r) => r.state === 'ok').length;
  const unknownCount = rows.filter((r) => r.state === 'stale').length;

  const parts = [];
  if (okCount) parts.push(`${okCount} up to date`);
  if (unknownCount) parts.push(`${unknownCount} not measurable`);
  const summary = parts.length
    ? `<div class="card col-full deploy-summary muted">${esc(parts.join(' · '))}</div>`
    : '';

  if (!visible.length) {
    return grid([
      `<div class="card col-full">${emptyState('No deployment drift.', '✓')}</div>`,
      summary,
    ].filter(Boolean));
  }
  return grid([...visible.map(deployCard), summary].filter(Boolean));
}

/**
 * Jobs that RAN and reported findings.
 *
 * These are deliberately not alerts: nothing is broken, so paging on them would
 * be the same "loud about the wrong thing" failure in a new costume. They are
 * also deliberately not hidden — a finding count is the whole point of running
 * an audit, and burying it behind a red "failed service" badge is why the live
 * grimnir-validate output went unread.
 */
function findingsFromSnapshots(snapshots = []) {
  const out = [];
  for (const s of snapshots) {
    const v = serviceView(s);
    if (v.kind !== 'timer' || v.timerOutcome !== 'findings') continue;
    out.push({ service: v.name, count: v.findings, lastRun: (v.timer && v.timer.lastRun) || null });
  }
  return out.sort((a, b) => a.service.localeCompare(b.service));
}

/** One compact line per job with findings. Renders nothing when there are none. */
function findingsFragment(findings = []) {
  if (!findings.length) return '';
  const items = findings.map((f) => `<div class="card">
    <div class="card-head">
      <span class="card-title">${esc(f.service)}</span>
      ${statusBadge('info', f.count != null ? `${f.count} findings` : 'findings')}
    </div>
    <div class="deploy-reason">Completed successfully. Review its report.</div>
  </div>`);
  return grid(items);
}

/** A section heading with an optional "view all →" affordance on the right. */
function sectionHead(title, href, linkLabel) {
  const link = href
    ? `<a href="${esc(href)}" class="page-sub section-link">${esc(linkLabel)} →</a>`
    : '';
  return `<div class="page-head section-head">
    <h2 class="page-title">${esc(title)}</h2>
    ${link}
  </div>`;
}

/** M5 health on Overview comes from the gateway, not the separate machine agent. */
function overviewFleetMachines(machines = []) {
  return machines.filter((machine) => String(machine && machine.hostname).toLowerCase() !== 'm5');
}

/**
 * Full Overview page. deps: { db, now, thresholds, snapshots, alertCount, overallStatus }.
 * The hero, fleet grid and services grid each refresh independently via their
 * own HTMX endpoints (the fleet/services endpoints already exist).
 */
function overviewPage(gitVersion, deps = {}) {
  const {
    db, now = Date.now(), thresholds, snapshots = [], alertCount = 0, alerts = null, versions = [], overallStatus = null, initialTelemetry = null,
  } = deps;
  const machines = overviewFleetMachines(buildMachines(db, now, thresholds, { baselineVersion: gitVersion }));
  const status = buildOverviewStatus({ machines, snapshots, alertCount, alerts, versions, overallStatus });
  const findings = findingsFromSnapshots(snapshots);
  const v = esc(gitVersion || 'dev');

  const key = (attr, value, label, on = false) => `<button type="button" class="rkey" ${attr}="${value}" aria-pressed="${on}">${label}</button>`;
  const opt = (attr, value, on = false) => `<button type="button" class="opt" ${attr}="${value}" aria-pressed="${on}">${value}</button>`;
  const channelKeys = `<div class="kset" role="group" aria-label="Channel"><span class="kl">channel</span>${key('data-metric', 'temp_cpu_c', 'TEMP', true)}${key('data-metric', 'cpu_pct', 'CPU')}${key('data-metric', 'ram_used_pct', 'RAM')}${key('data-metric', 'stack', 'STACK')}</div>`;
  const windowKeys = `<div class="kset" role="group" aria-label="Window"><span class="kl">window</span>${key('data-range', '6h', '06H')}${key('data-range', '24h', '24H', true)}${key('data-range', '7d', '07D')}${key('data-range', '30d', '30D')}</div>`;

  const content = `<div id="cmd-lamps" class="lamps-w" hx-get="/api/overview/status" hx-trigger="every 30s" hx-swap="innerHTML">${overviewStatusSection(status)}</div>
  <main>
    <h1 class="sr">Command deck</h1>
    <section id="hw-console" class="hero" aria-label="Fleet and thermal telemetry">
      <div class="stage">
        <div id="hw-hosts" class="orbit" role="group" aria-label="Host selector"></div>
        <div class="tube"><div id="hw-tube" class="tube-f" role="img" aria-label="Fleet history"><div class="core" id="hw-core"><small>telemetry</small><b>—</b><em>waiting</em></div></div><div id="hw-hit" class="hit"></div></div>
        <button type="button" class="rkey big k-reset" data-act="reset" disabled>RESET<br>ZOOM</button>
        <button type="button" class="rkey big k-exp" data-act="flat" id="hw-expand">FLAT<br>[F]</button>
      </div>
      <div class="side">
        <div class="tty">${glass()}<div class="tty-in"><div class="scroll" id="tty-log" role="log" aria-label="Terminal output" tabindex="0"></div>
          <div class="prompt"><label for="tty-in">heimdall&gt;</label><input id="tty-in" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="type help"></div></div></div>
        <div class="kgrp">${channelKeys}${windowKeys}</div>
      </div>
    </section>

    <section id="proj-deck" class="ops" aria-label="Project manifest">
      <div class="tty">${glass()}<div class="tty-in">
        <h2 class="ln cmd">heimdall&gt; <span id="proj-cmd">projects --show all --sort open</span></h2>
        <div class="opts"><span>show</span>${opt('data-proj-filter', 'all', true)}${opt('data-proj-filter', 'open')}${opt('data-proj-filter', 'measured')}<span class="gap">sort</span>${opt('data-proj-sort', 'open', true)}${opt('data-proj-sort', 'runrate')}${opt('data-proj-sort', 'name')}<label for="proj-search" class="gap">grep</label><input id="proj-search" type="text" autocomplete="off" spellcheck="false" placeholder="repo or ID"></div>
        <div class="pj-w"><table class="pj"><thead><tr><th scope="col" class="l" data-col="name">id</th><th scope="col" class="l x">repo</th><th scope="col" class="l x">deploy</th><th scope="col" data-col="open">open</th><th scope="col">act</th><th scope="col" data-col="runrate">run/wk</th><th scope="col" class="x">7d</th><th scope="col" class="x">30d</th><th scope="col" class="l">8 weeks</th><th scope="col" class="l x">cycle</th><th scope="col">cov</th><th scope="col">ci</th><th scope="col" class="x">cplx</th><th scope="col" class="x">un/reg</th></tr></thead><tbody id="proj-rows"></tbody></table></div>
        <div class="ln muted proj-n" id="proj-note">Reading Plane tickets and code health</div>
      </div></div>
      <div class="dw"><div class="dial" id="proj-dial" role="img" aria-label="No project selected"></div><table class="leg"><tbody id="proj-leg"></tbody></table></div>
    </section>

    <div id="hw-flat" class="xp" role="dialog" aria-label="Flat oscilloscope" hidden>
      <div class="sl"><h2 class="disp">Flat scope</h2><span id="hw-foot"></span><span><b id="hw-from"></b> to <b id="hw-to"></b> UTC</span></div>
      <div class="xp-b"><div class="xp-g" id="hw-fhosts" role="group" aria-label="Host selector"></div>
        <div class="tty">${glass('#060c08')}<div class="plot">
          <div class="rb-cap" id="hw-rbcap"><span>heimdall&gt; <span id="hw-arg"></span></span><span class="rb-key"><i class="g-online"></i>online</span><span class="rb-key"><i class="g-stale"></i>stale</span><span class="rb-key"><i class="g-offline"></i>offline</span><span class="rb-key"><i class="g-sleeping"></i>sleep</span><span class="rb-key"><i class="g-nodata"></i>no data</span></div>
          <div class="sc-yl" id="hw-yl"></div><div class="scope" id="hw-scope"></div><div class="sc-yr" id="hw-yr"></div><div class="sc-x" id="hw-x"></div>
          <div class="fhit" id="hw-fhit"><i class="cur" id="hw-fcur" hidden></i><div class="lock" id="hw-flock" hidden><span></span></div></div>
        </div></div></div>
      <div class="xp-k">${channelKeys}${windowKeys}<div class="kset end"><button type="button" class="rkey" data-act="reset" disabled>RST</button><button type="button" class="rkey c-amber" data-act="flat" id="hw-close">ESC</button></div></div>
    </div>

    <details class="more"><summary>attention lists and M5 usage</summary>
      ${sectionHead('M5 inference', '/services/m5-gateway', 'Models and details')}
      ${grid([`<div class="card col-full" hx-get="/api/plugins/inference/m5-gateway/m5-overview" hx-trigger="load, every 60s" hx-swap="innerHTML">
        <div class="m5-note">Loading M5 usage…</div>
      </div>`])}
      ${sectionHead('Fleet attention', '/fleet', 'View fleet')}
      <div hx-get="/api/overview/fleet" hx-trigger="every 30s" hx-swap="innerHTML">
        ${fleetGridFragment(db, now, thresholds, { machines, exceptionsOnly: true, excludeHostnames: ['m5'], baselineVersion: gitVersion })}
      </div>
      ${sectionHead('Service attention', '/services', 'View services')}
      <div hx-get="/api/services/grid?mode=exceptions" hx-trigger="every 60s" hx-swap="innerHTML">
        ${servicesGridFragment(snapshots, { exceptionsOnly: true })}
      </div>
      ${findings.length ? `${sectionHead('Findings')}
      ${findingsFragment(findings)}` : ''}
      ${sectionHead('Deployment attention')}
      <div hx-get="/api/overview/deploys?mode=exceptions" hx-trigger="every 60s" hx-swap="innerHTML">
        ${deploysGridFragment(versions, { exceptionsOnly: true })}
      </div>
    </details>
  </main>
  ${initialTelemetry ? `<template id="hw-seed">${esc(JSON.stringify(initialTelemetry))}</template>` : ''}
  ${Array.isArray(alerts) ? `<template id="alerts-seed">${esc(JSON.stringify(alerts))}</template>` : ''}`;

  return pageShell({
    title: 'Heimdall — Command Deck',
    active: '/',
    gitVersion,
    content,
    console: true,
    head: `  <link rel="stylesheet" href="/css/inference.css?v=${v}">
  <script src="/command-deck.js?v=${v}" defer></script>`,
  });
}

module.exports = {
  buildOverviewStatus, overviewStatusFragment, overviewStatusSection,
  buildDeployRows, deploysGridFragment, overviewPage,
  overviewFleetMachines,
  findingsFromSnapshots, findingsFragment,
};
