'use strict';

/**
 * project-cards.js — unified per-project view-model joining:
 *   1. Plane ticket metrics (open count, in-progress, done %, 7d/30d closed,
 *      weekly runrate + 8-week throughput sparkline, active cycle progress)
 *   2. Objective Code Health measurements (coverage %, complex functions,
 *      CI first-attempt rate, unused candidates, confirmed regressions)
 *   3. Deployment drift status from `service_versions` (when deployed)
 */

const { REPOSITORIES } = require('./code-health/registry');
const { getObjectiveHistory, readObjectiveSourceState } = require('./code-health/store');
const { driftStateFromRow } = require('./drift-compare');

// Canonical mapping from Plane project identifier -> GitHub repo name.
const PLANE_TO_REPO = Object.freeze({
  GRIM: 'grimnir',
  MUNIN: 'munin-memory',
  HUGIN: 'hugin',
  INFER: 'gille-inference',
  BROKKR: 'brokkr',
  HEIM: 'heimdall',
  MIMIR: 'mimir',
  SKULD: 'skuld',
  RATA: 'ratatoskr',
  CCONF: 'claude-config',
  SKILLS: 'skills',
  SKILLSP: 'skills-private',
  SWARM: 'agent-swarm-evaluation',
  SAGA: 'sagascript',
  GOPS: 'grimnir-ops',
  NOX: 'nox',
  CBATTLE: 'cbattle',
  MZERO: 'mzero',
  TOKEN: 'tokenatlas',
});

const REPO_TO_PLANE = Object.freeze(
  Object.fromEntries(Object.entries(PLANE_TO_REPO).map(([k, v]) => [v, k])),
);

const CI_ELIGIBLE = new Set(['success', 'failure', 'infra_failure']);

/**
 * Pure: extract a concise, accurate code-health summary from getObjectiveHistory().
 */
function summarizeCodeHealth(history, sourceState = null) {
  const slots = Array.isArray(history?.slots) ? history.slots : [];
  const summary = {
    registered: true,
    measured: false,
    collectionStatus: sourceState?.status || 'not-collected',
    lastCollectedAt: sourceState?.last_success_at || null,
    coveragePct: null,
    coverageDetail: null,
    complexAbove: null,
    complexEligible: null,
    ciFirstAttemptPct: null,
    ciDetail: null,
    unusedCandidates: null,
    unusedGraphStatus: null,
    confirmedRegressions: null,
    measuredCount: 0,
  };

  let coveredSum = 0;
  let eligibleSum = 0;
  let complexAboveSum = 0;
  let complexEligibleSum = 0;
  let hasComplex = false;
  let ciSuccessSum = 0;
  let ciEligibleSum = 0;
  let unusedSum = 0;
  let hasUnused = false;
  const unusedGraphs = new Set();
  let regSum = 0;
  let hasReg = false;

  for (const slot of slots) {
    if (!slot) continue;
    const slotStatus = slot.latest?.current_status || slot.latest?.status || slot.status;
    if (slotStatus !== 'measured' || !slot.latest || !slot.latest.payload) continue;
    const p = slot.latest.payload;
    summary.measured = true;
    summary.measuredCount += 1;

    if (slot.metric === 'coverage' && Number.isFinite(p.covered) && Number.isFinite(p.eligible) && p.eligible > 0) {
      coveredSum += p.covered;
      eligibleSum += p.eligible;
    } else if (slot.metric === 'complex_functions' && Number.isFinite(p.above_threshold_functions)) {
      hasComplex = true;
      complexAboveSum += p.above_threshold_functions;
      if (Number.isFinite(p.eligible_functions)) complexEligibleSum += p.eligible_functions;
    } else if (slot.metric === 'ci_first_attempt' && Array.isArray(p.runs)) {
      for (const run of p.runs) {
        if (CI_ELIGIBLE.has(run?.overall_conclusion)) {
          ciEligibleSum += 1;
          if (run.overall_conclusion === 'success') ciSuccessSum += 1;
        }
      }
    } else if (slot.metric === 'unused_candidates' && Number.isFinite(p.candidate_count)) {
      hasUnused = true;
      unusedSum += p.candidate_count;
      unusedGraphs.add(p.graph_status === 'qualified' ? 'qualified' : 'unqualified');   // anything but an explicit qualified graph is unqualified
    } else if (slot.metric === 'confirmed_regressions' && Array.isArray(p.regressions)) {
      hasReg = true;
      regSum += p.regressions.length;
    }
  }

  if (eligibleSum > 0) {
    summary.coveragePct = Math.round((coveredSum / eligibleSum) * 100);
    summary.coverageDetail = `${coveredSum}/${eligibleSum}`;
  }
  if (hasComplex) {
    summary.complexAbove = complexAboveSum;
    summary.complexEligible = complexEligibleSum || null;
  }
  if (ciEligibleSum > 0) {
    summary.ciFirstAttemptPct = Math.round((ciSuccessSum / ciEligibleSum) * 100);
    summary.ciDetail = `${ciSuccessSum}/${ciEligibleSum}`;
  }
  if (hasUnused) {
    summary.unusedCandidates = unusedSum;
    // A raw candidate total may be shown, but never without saying whether its graph is qualified.
    summary.unusedGraphStatus = unusedGraphs.size > 1 ? 'mixed' : [...unusedGraphs][0];
  }
  if (hasReg) summary.confirmedRegressions = regSum;

  return summary;
}

/**
 * Load code-health summaries for all registered repos from SQLite.
 */
async function loadCodeHealthSummaries(db, { now = Date.now(), enabled = true, configured = true, reader = null } = {}) {
  const byRepo = new Map();
  if (!db) return byRepo;
  const asOf = new Date(now);
  const readHistory = reader?.getObjectiveHistory || getObjectiveHistory;
  const readState = reader?.readObjectiveSourceState || readObjectiveSourceState;
  for (const repo of REPOSITORIES) {
    try {
      const history = await readHistory(db, {
        repoOwner: repo.owner,
        repoName: repo.name,
        days: 90,
        asOf,
      });
      const sourceState = await Promise.resolve(readState(db, {
        repoOwner: repo.owner,
        repoName: repo.name,
        enabled,
        configured,
      }));
      byRepo.set(repo.name, summarizeCodeHealth(history, sourceState));
    } catch {
      byRepo.set(repo.name, { registered: true, measured: false, collectionStatus: 'unavailable' });
    }
  }
  return byRepo;
}

function repoSlugForProject(identifier, name) {
  const id = String(identifier || '').toUpperCase();
  if (PLANE_TO_REPO[id]) return PLANE_TO_REPO[id];
  const clean = String(name || identifier || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
  return clean || id.toLowerCase();
}

/**
 * Pure: assemble unified project cards for the command deck and `/api/command/projects`.
 */
function buildProjectCards({ planeState = null, codeHealthByRepo = new Map(), versions = [], now = Date.now() } = {}) {
  const deployByService = new Map();
  for (const v of versions || []) {
    if (!v || !v.service) continue;
    const state = driftStateFromRow(v);
    deployByService.set(String(v.service).toLowerCase(), {
      service: v.service,
      state,
      behind: state === 'drift' && Number.isFinite(v.commits_behind) && v.commits_behind > 0 ? v.commits_behind : null,
      deployed: v.deployed_commit ? String(v.deployed_commit).slice(0, 7) : null,
    });
  }

  const cards = [];
  const seenRepos = new Set();
  const planeProjects = Array.isArray(planeState?.snapshot?.projects) ? planeState.snapshot.projects : [];

  for (const p of planeProjects) {
    const repo = repoSlugForProject(p.identifier, p.name);
    seenRepos.add(repo);
    const codeHealth = codeHealthByRepo.get(repo) || { registered: false, measured: false, collectionStatus: 'unregistered' };
    const deploy = deployByService.get(repo) || null;
    const weekly = Array.isArray(p.weekly) ? p.weekly : [];

    cards.push({
      id: p.identifier,
      name: p.name || p.identifier,
      repo,
      hasPlane: true,
      tickets: {
        open: p.open ?? 0,
        inProgress: p.groups?.started ?? 0,
        todo: p.groups?.unstarted ?? 0,
        backlog: p.groups?.backlog ?? 0,
        completed: p.groups?.completed ?? 0,
        total: p.total ?? 0,
        pctDone: p.pct ?? 0,
        closed7d: p.closed7d ?? 0,
        closed30d: p.closed30d ?? 0,
        runratePerWeek: p.runratePerWeek ?? 0,
        weekly,
        activeCycle: p.activeCycle || null,
        truncated: !!p.truncated,
      },
      codeHealth,
      deploy,
    });
  }

  // Also include registered code-health repositories that do not appear in Plane.
  for (const repo of REPOSITORIES) {
    if (seenRepos.has(repo.name)) continue;
    const codeHealth = codeHealthByRepo.get(repo.name) || { registered: true, measured: false, collectionStatus: 'not-collected' };
    const id = REPO_TO_PLANE[repo.name] || repo.name.toUpperCase().slice(0, 8);
    cards.push({
      id,
      name: repo.name === 'sagascript' ? 'SagaScript' : repo.name,
      repo: repo.name,
      hasPlane: false,
      tickets: null,
      codeHealth,
      deploy: deployByService.get(repo.name) || null,
    });
  }

  // Sort: projects with code health + open tickets or high activity first, then by open desc, then id.
  cards.sort((a, b) => {
    const openDiff = (b.tickets?.open ?? -1) - (a.tickets?.open ?? -1);
    if (openDiff !== 0) return openDiff;
    const chDiff = (b.codeHealth?.measured ? 1 : 0) - (a.codeHealth?.measured ? 1 : 0);
    if (chDiff !== 0) return chDiff;
    return a.id.localeCompare(b.id);
  });

  const totals = planeState?.snapshot?.totals || null;
  return {
    generatedAt: new Date(now).toISOString(),
    plane: {
      configured: !!planeState?.configured,
      stale: !!planeState?.stale,
      fetchedAt: planeState?.fetchedAt || null,
      error: planeState?.error || null,
      totals,
    },
    projects: cards,
  };
}

module.exports = {
  PLANE_TO_REPO,
  summarizeCodeHealth,
  loadCodeHealthSummaries,
  buildProjectCards,
  repoSlugForProject,
};
