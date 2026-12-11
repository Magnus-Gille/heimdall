'use strict';

/**
 * workflow-watch.js — alert on scheduled GitHub Actions workflows (HEIM-113).
 *
 * Some checks run off-host as scheduled GitHub workflows, for example
 * munin-memory's daily TLS posture check (`tls-posture.yml`). GitHub emails the
 * owner when one fails, but nothing reached Heimdall's alert surface. This polls
 * the newest completed run of each configured workflow through the public REST
 * API and keeps one alert per workflow in step with it:
 *
 *   newest completed run failed      → alert at the watch's severity (default
 *                                      critical, so it is pushed), with run URL
 *   newest completed run succeeded   → resolve
 *   no completed run within max age  → warning: the check stopped running
 *   GitHub unreachable / rate-limited / malformed → no change (never flap)
 *
 * Cancelled and skipped runs carry no verdict and are passed over. Only
 * `schedule` and `workflow_dispatch` runs on the default branch count, so a
 * pull-request run of a changed workflow cannot raise or clear the alert.
 *
 * Public repositories only: no credential is sent. Polling is gated to at most
 * one cycle in POLL_EVERY_CYCLES (every 30 min with the 5-min collector), one
 * request per watch, far inside GitHub's 60 req/h unauthenticated limit.
 */

const fs = require('fs');
const path = require('path');
const { createAlert, resolveAlert } = require('./db');

const CATEGORY = 'workflow';
const HOST = 'control-node';
const API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
const CYCLE_MS = 5 * 60_000;
const POLL_EVERY_CYCLES = 6;
const VERDICT_EVENTS = new Set(['schedule', 'workflow_dispatch']);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const NO_VERDICT = new Set(['cancelled', 'skipped', 'neutral', 'stale']);
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW_RE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const SEVERITIES = new Set(['warning', 'critical']);

const COMMITTED_CONFIG_PATH = path.join(__dirname, '..', 'heimdall.config.json');

/** Validate `workflow_watches`; invalid entries are dropped with a reason. */
function validateWatches(raw) {
  const watches = [];
  const errors = [];
  if (raw === undefined) return { watches, errors };
  if (!Array.isArray(raw)) return { watches, errors: ['workflow_watches must be an array'] };
  raw.forEach((w, i) => {
    const where = `workflow_watches[${i}]`;
    if (!w || typeof w !== 'object' || Array.isArray(w)) { errors.push(`${where}: expected an object`); return; }
    if (typeof w.repo !== 'string' || !REPO_RE.test(w.repo)) { errors.push(`${where}.repo: expected owner/name`); return; }
    if (typeof w.workflow !== 'string' || !WORKFLOW_RE.test(w.workflow)) { errors.push(`${where}.workflow: expected a workflow file name`); return; }
    if (typeof w.label !== 'string' || !w.label.trim() || w.label.length > 80) { errors.push(`${where}.label: 1-80 chars`); return; }
    if (!Number.isFinite(w.max_age_hours) || w.max_age_hours <= 0) { errors.push(`${where}.max_age_hours: positive number`); return; }
    const severity = w.severity === undefined ? 'critical' : w.severity;
    if (!SEVERITIES.has(severity)) { errors.push(`${where}.severity: warning or critical`); return; }
    const branch = w.branch === undefined ? 'main' : w.branch;
    if (typeof branch !== 'string' || !/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) { errors.push(`${where}.branch: invalid`); return; }
    watches.push(Object.freeze({
      repo: w.repo, workflow: w.workflow, label: w.label.trim(),
      maxAgeMs: w.max_age_hours * 3600_000, severity, branch,
    }));
  });
  return { watches, errors };
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/**
 * Like `backups`: the committed config owns the watch list, and a private
 * overlay selected by HEIMDALL_CONFIG_PATH replaces it only when it supplies
 * `workflow_watches` itself (an empty array turns watching off).
 */
function loadWorkflowWatches(
  configPath = process.env.HEIMDALL_CONFIG_PATH || COMMITTED_CONFIG_PATH,
  committedPath = COMMITTED_CONFIG_PATH,
) {
  const overlay = configPath === committedPath ? null : readJson(configPath);
  const source = overlay && Object.prototype.hasOwnProperty.call(overlay, 'workflow_watches')
    ? overlay : readJson(committedPath);
  return validateWatches(source ? source.workflow_watches : undefined);
}

/** True on one collector cycle in POLL_EVERY_CYCLES, by wall clock (stateless). */
function isPollCycle(now) {
  return Math.floor(now / CYCLE_MS) % POLL_EVERY_CYCLES === 0;
}

const failTitle = (w) => `Workflow failing: ${w.label}`;
const staleTitle = (w) => `Workflow not running: ${w.label}`;

/** Fetch recent runs; returns an array of runs or null on any transport/shape problem. */
async function fetchRuns(w, fetchImpl) {
  const url = `${API}/repos/${w.repo}/actions/workflows/${encodeURIComponent(w.workflow)}/runs`
    + `?branch=${encodeURIComponent(w.branch)}&per_page=20`;
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'heimdall-workflow-watch', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error',
      signal: globalThis.AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body && Array.isArray(body.workflow_runs) ? body.workflow_runs : null;
  } catch {
    return null;
  }
}

/** Newest completed run with a verdict, among schedule/dispatch runs. */
function newestVerdict(runs) {
  const usable = runs
    .filter((r) => r && VERDICT_EVENTS.has(r.event) && r.status === 'completed'
      && typeof r.conclusion === 'string' && !NO_VERDICT.has(r.conclusion)
      && Number.isFinite(Date.parse(r.created_at)))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return usable[0] || null;
}

function safeRunUrl(run, w) {
  const url = typeof run.html_url === 'string' ? run.html_url : '';
  return url.startsWith(`https://github.com/${w.repo}/actions/runs/`) ? url : `https://github.com/${w.repo}/actions`;
}

/**
 * @param {object} db
 * @param {object} opts { watches, now, fetch, force, createAlert, resolveAlert }
 */
async function evaluateWorkflowWatches(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const out = { polled: false, failing: [], passing: [], stale: [], unknown: [] };
  const watches = opts.watches ?? loadWorkflowWatches().watches;
  if (!watches.length) return out;
  if (!opts.force && !isPollCycle(now)) return out;
  out.polled = true;
  const create = opts.createAlert || createAlert;
  const resolve = opts.resolveAlert || resolveAlert;
  const fetchImpl = opts.fetch || globalThis.fetch;

  for (const w of watches) {
    const runs = await fetchRuns(w, fetchImpl);
    if (!runs) { out.unknown.push(w.label); continue; }
    const run = newestVerdict(runs);
    const ageMs = run ? now - Date.parse(run.created_at) : Infinity;

    if (ageMs > w.maxAgeMs) {
      create(db, HOST, CATEGORY, 'warning', staleTitle(w),
        run
          ? `${w.repo} ${w.workflow}: newest completed run is from ${run.created_at}, older than ${w.maxAgeMs / 3600_000}h.`
          : `${w.repo} ${w.workflow}: no completed scheduled run found on ${w.branch}.`);
      out.stale.push(w.label);
    } else {
      resolve(db, HOST, staleTitle(w));
    }

    if (!run) continue;
    if (FAILED.has(run.conclusion)) {
      create(db, HOST, CATEGORY, w.severity, failTitle(w),
        `${w.repo} ${w.workflow}: run of ${run.created_at} ended ${run.conclusion}. See ${safeRunUrl(run, w)}`);
      out.failing.push(w.label);
    } else if (run.conclusion === 'success') {
      resolve(db, HOST, failTitle(w));
      out.passing.push(w.label);
    }
  }
  return out;
}

module.exports = {
  evaluateWorkflowWatches, loadWorkflowWatches, validateWatches, isPollCycle, newestVerdict,
  failTitle, staleTitle, CATEGORY,
};
