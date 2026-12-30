'use strict';

/**
 * plane.js — read-only Plane CE (ticket system) data layer for the /tickets view.
 *
 * Heimdall runs on the Pi; Plane runs on M5. Like src/m5.js this pulls LIVE over the
 * tailnet and degrades gracefully. Config (all optional; unset PLANE_API_KEY = disabled):
 *   PLANE_BASE_URL         e.g. http://192.0.2.30:8082 (no trailing slash needed)
 *   PLANE_API_KEY          use a dedicated viewer-role bot user: Plane keys carry the
 *                          owning user's rights, so never reuse an admin key here
 *   PLANE_WORKSPACE_SLUG   default "gille"
 *   PLANE_PROJECTS         comma list of project identifiers (default: core set below)
 *
 * Only aggregates leave this module (counts, dates, project identifiers, and free-text
 * cycle/module names, which the renderer escapes). Ticket titles/descriptions are never
 * fetched into the snapshot. Upstream error text is mapped to fixed codes, never relayed.
 */

const DEFAULT_PROJECTS = [
  'GRIM', 'MUNIN', 'HUGIN', 'INFER', 'BROKKR', 'GOPS', 'CCONF', 'HEIM', 'MIMIR',
  'SKULD', 'RATA', 'MZERO', 'SKILLS', 'SKILLSP', 'NOX', 'CBATTLE', 'SWARM', 'TOKEN',
];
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
const GROUPS = ['backlog', 'unstarted', 'started', 'completed', 'cancelled'];
const MAX_SPRINT_MARKERS = 24;
const MAX_SPRINT_LABEL_LEN = 80;
const REQUEST_TIMEOUT_MS = 8000;
const PAGE_SIZE = 100;
const MAX_PAGES = 30;          // 3000 issues/project ceiling; marks the project truncated
const CONCURRENCY = 2;         // Plane's default limit is ~60 req/min per key; lists per project run sequentially
const MAX_RETRY_WAIT_S = 60;
const MAX_ATTEMPTS = 4;
const REFRESH_DEADLINE_MS = 120000;
const FAILURE_BACKOFF_MS = 30000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const WEEKS = 12;
const DAY = 86400000;

// Endpoint noun is one constant: newer Plane versions rename /issues/ to /work-items/.
const ISSUES_PATH = 'issues';

function settings(env = process.env) {
  const list = (env.PLANE_PROJECTS || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  return {
    baseUrl: (env.PLANE_BASE_URL || '').replace(/\/+$/, ''),
    apiKey: env.PLANE_API_KEY || '',
    workspace: env.PLANE_WORKSPACE_SLUG || 'gille',
    projects: list.length ? list : DEFAULT_PROJECTS,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(cfg, urlPath, query, fetchImpl) {
  const qs = new URLSearchParams(query).toString();
  const url = `${cfg.baseUrl}/api/v1/workspaces/${encodeURIComponent(cfg.workspace)}/${urlPath}/${qs ? `?${qs}` : ''}`;
  const wait = cfg.sleep || sleep;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    let res;
    try {
      // redirect:'error' — never forward the API key to a redirect target.
      res = await fetchImpl(url, { headers: { 'X-API-Key': cfg.apiKey, Accept: 'application/json' }, signal: ctrl.signal, redirect: 'error' });
    } catch (err) {
      throw new Error(err?.name === 'AbortError' ? 'Plane timeout' : 'Plane unreachable', { cause: err });
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429) {
      if (attempt === MAX_ATTEMPTS) throw new Error('Plane rate limited');
      const hinted = Number(res.headers?.get?.('retry-after'));
      await wait(Math.min(Number.isFinite(hinted) && hinted > 0 ? hinted : 5 * attempt, MAX_RETRY_WAIT_S) * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Plane HTTP ${res.status}`);
    try {
      return await res.json();
    } catch (err) {
      throw new Error('Plane bad response', { cause: err });
    }
  }
  throw new Error('Plane rate limited');
}

/** Follow Plane's cursor pagination; tolerate a bare array. Returns { items, truncated }. */
async function listAll(cfg, urlPath, fetchImpl, maxPages = MAX_PAGES) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    const body = await request(cfg, urlPath, { per_page: PAGE_SIZE, ...(cursor ? { cursor } : {}) }, fetchImpl);
    if (Array.isArray(body)) return { items: items.concat(body), truncated: false };
    items.push(...(Array.isArray(body?.results) ? body.results : []));
    if (!body?.next_page_results || !body?.next_cursor) return { items, truncated: false };
    cursor = body.next_cursor;
  }
  return { items, truncated: true };
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Fetch raw per-project data. A failing project is recorded, not fatal. */
async function fetchRaw(cfg, fetchImpl, previous = new Map()) {
  const all = await listAll(cfg, 'projects', fetchImpl);
  const wanted = new Set(cfg.projects);
  const projects = all.items.filter((p) => p && wanted.has(String(p.identifier).toUpperCase()) && !p.archived_at);
  const errors = [];
  const raw = await mapLimit(projects, CONCURRENCY, async (p) => {
    const base = `projects/${encodeURIComponent(p.id)}`;
    const id = String(p.identifier).toUpperCase();
    try {
      const states = await listAll(cfg, `${base}/states`, fetchImpl);
      const issues = await listAll(cfg, `${base}/${ISSUES_PATH}`, fetchImpl);
      let cycleItems = [];
      try {
        cycleItems = (await listAll(cfg, `${base}/cycles`, fetchImpl)).items;
      } catch {
        // Best-effort: non-2xx or disabled cycles must not affect project/issue fetching.
        cycleItems = previous.get(id)?.cycles || [];
      }
      const modules = await listAll(cfg, `${base}/modules`, fetchImpl);
      return {
        identifier: id, name: String(p.name || p.identifier),
        states: states.items, issues: issues.items, cycles: cycleItems, modules: modules.items,
        truncated: issues.truncated,
      };
    } catch (err) {
      errors.push({ project: id, error: err.message });
      return previous.get(id) || null; // carry the last good data forward; the page flags the project
    }
  });
  return { raw: raw.filter(Boolean), errors };
}

const ts = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

function normalizeRepoSlug(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
}

function sanitizeCycleLabel(name) {
  // Strip control characters (C0/DEL) and collapse whitespace into a bounded label.
  const cleaned = String(name || '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ') // eslint-disable-line no-control-regex
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'Cycle').slice(0, MAX_SPRINT_LABEL_LEN);
}

function matchProjectIdentifier(rawByProject, repoSlug) {
  const slug = normalizeRepoSlug(repoSlug);
  if (!slug || !rawByProject || typeof rawByProject.get !== 'function') return null;
  const mapped = REPO_TO_PLANE[slug];
  if (mapped && rawByProject.has(mapped)) return mapped;
  for (const [id, project] of rawByProject.entries()) {
    if (String(id).toLowerCase() === slug) return id;
    if (normalizeRepoSlug(project?.name) === slug) return id;
  }
  return null;
}

/** Pure: raw Plane project -> bounded, dated sprint markers for code-health views. */
function buildSprintMarkers(project, { since = null, asOf = null, now = Date.now(), limit = MAX_SPRINT_MARKERS } = {}) {
  if (!project || !Array.isArray(project.cycles)) return [];
  const cap = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_SPRINT_MARKERS) : MAX_SPRINT_MARKERS;
  const sinceMs = since != null ? (typeof since === 'number' && Number.isFinite(since) ? since : ts(since)) : null;
  const asOfMs = asOf != null ? (typeof asOf === 'number' && Number.isFinite(asOf) ? asOf : ts(asOf)) : null;
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const identifier = String(project.identifier || '').toUpperCase();
  const markers = [];

  for (const c of project.cycles) {
    if (!c || typeof c !== 'object' || c.archived_at) continue;
    const startMs = ts(c.start_date);
    const endMs = ts(c.end_date);
    if (startMs === null || endMs === null || endMs < startMs) continue;
    const endInclusiveMs = endMs + DAY;
    if (sinceMs !== null && endInclusiveMs <= sinceMs) continue;
    if (asOfMs !== null && startMs > asOfMs) continue;
    markers.push({
      label: sanitizeCycleLabel(c.name),
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      at: new Date(startMs).toISOString(),
      source: 'plane-cycle',
      active: nowMs >= startMs && nowMs < endInclusiveMs,
      project: identifier,
    });
  }

  markers.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end) || a.label.localeCompare(b.label));
  return markers.length > cap ? markers.slice(-cap) : markers;
}

function weekStart(ms) {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}

/** Pure: raw per-project data -> aggregate snapshot used by the page and JSON API. */
function buildSnapshot(raw, now = Date.now()) {
  const thisWeek = weekStart(now);
  const weekly = Array.from({ length: WEEKS }, (_, i) => ({
    weekStart: thisWeek - (WEEKS - 1 - i) * 7 * DAY,
    opened: 0,
    closed: 0,
  }));
  const totalGroups = { backlog: 0, unstarted: 0, started: 0, completed: 0, cancelled: 0, other: 0 };
  const totals = {
    total: 0,
    open: 0,
    closed7d: 0,
    closed30d: 0,
    opened7d: 0,
    opened30d: 0,
    inCycle: 0,
    groups: totalGroups,
  };
  const projects = [];
  const cycles = [];
  const modules = [];

  for (const p of raw) {
    const groupOf = new Map((p.states || []).map((s) => [s.id, s.group]));
    const groups = { backlog: 0, unstarted: 0, started: 0, completed: 0, cancelled: 0, other: 0 };
    const projectWeekly = Array.from({ length: 8 }, (_, i) => ({
      weekStart: thisWeek - (7 - i) * 7 * DAY,
      closed: 0,
    }));
    let projectClosed7d = 0;
    let projectClosed30d = 0;

    for (const issue of p.issues || []) {
      if (issue.archived_at) continue;
      let g = groupOf.get(typeof issue.state === 'object' ? issue.state?.id : issue.state);
      if (!GROUPS.includes(g)) g = 'other';
      groups[g]++;
      totalGroups[g]++;
      totals.total++;
      if (g !== 'completed' && g !== 'cancelled') totals.open++;
      const created = ts(issue.created_at);
      if (created !== null) {
        if (now - created <= 7 * DAY) totals.opened7d++;
        if (now - created <= 30 * DAY) totals.opened30d++;
        const oBucket = weekly.find((w) => created >= w.weekStart && created < w.weekStart + 7 * DAY);
        if (oBucket) oBucket.opened++;
      }
      if (g === 'completed') {
        const done = ts(issue.completed_at);
        if (done !== null) {
          if (now - done <= 7 * DAY) {
            totals.closed7d++;
            projectClosed7d++;
          }
          if (now - done <= 30 * DAY) {
            totals.closed30d++;
            projectClosed30d++;
          }
          const bucket = weekly.find((w) => done >= w.weekStart && done < w.weekStart + 7 * DAY);
          if (bucket) bucket.closed++;
          const pBucket = projectWeekly.find((w) => done >= w.weekStart && done < w.weekStart + 7 * DAY);
          if (pBucket) pBucket.closed++;
        }
      }
    }

    let activeCycle = null;
    for (const c of p.cycles || []) {
      const start = ts(c.start_date), end = ts(c.end_date);
      if (start === null || end === null || now < start || now > end + DAY) continue; // current only
      const total = num(c.total_issues) ?? 0;
      const completed = num(c.completed_issues) ?? 0;
      const cancelled = num(c.cancelled_issues) ?? 0;
      totals.inCycle += Math.max(0, total - completed - cancelled);
      const cycleSummary = {
        project: p.identifier, name: String(c.name || 'Cycle'), start, end, total, completed, cancelled,
        pct: total ? Math.round((completed / total) * 100) : 0,
        elapsedPct: Math.max(0, Math.min(100, Math.round(((now - start) / (end + DAY - start)) * 100))),
        daysLeft: Math.max(0, Math.ceil((end + DAY - now) / DAY)),
      };
      cycles.push(cycleSummary);
      if (!activeCycle) activeCycle = cycleSummary;
    }

    const count = Object.values(groups).reduce((a, b) => a + b, 0);
    const finished = groups.completed + groups.cancelled;
    projects.push({
      identifier: p.identifier,
      name: p.name,
      groups,
      total: count,
      open: count - finished,
      pct: count ? Math.round((groups.completed / count) * 100) : 0,
      closed7d: projectClosed7d,
      closed30d: projectClosed30d,
      runratePerWeek: Number(((projectClosed30d / 30) * 7).toFixed(1)),
      weekly: projectWeekly,
      activeCycle,
      truncated: !!p.truncated,
    });

    for (const m of p.modules || []) {
      if (m.archived_at || ['completed', 'cancelled'].includes(String(m.status || '').toLowerCase())) continue;
      const total = num(m.total_issues), completed = num(m.completed_issues);
      modules.push({
        project: p.identifier, name: String(m.name || 'Module'), status: String(m.status || 'unknown'),
        start: ts(m.start_date), target: ts(m.target_date), total, completed,
        pct: total ? Math.round(((completed ?? 0) / total) * 100) : null,
      });
    }
  }

  projects.sort((a, b) => b.open - a.open || a.identifier.localeCompare(b.identifier));
  cycles.sort((a, b) => a.project.localeCompare(b.project));
  modules.sort((a, b) => (a.target ?? Infinity) - (b.target ?? Infinity));
  return { totals, projects, cycles, modules, weekly };
}

// ── cache: single-flight, stale-on-error, never fetch inside a warm page request ──
function createPlaneClient({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now, ttlMs = CACHE_TTL_MS, sleepImpl = sleep } = {}) {
  let cache = null;       // { snapshot, errors, fetchedAt, rawByProject }
  let lastFailureAt = 0;
  let lastError = null;
  let inflight = null;

  function refresh() {
    const cfg = { ...settings(env), sleep: sleepImpl };
    inflight ||= (async () => {
      try {
        const previous = cache ? cache.rawByProject : new Map();
        const work = fetchRaw(cfg, fetchImpl, previous);
        let timer;
        const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Plane refresh timed out')), REFRESH_DEADLINE_MS); });
        const { raw, errors } = await Promise.race([work, deadline]).finally(() => clearTimeout(timer));
        if (raw.length === 0 && errors.length > 0) throw new Error(errors[0].error); // total failure: keep last good cache
        cache = {
          snapshot: buildSnapshot(raw, now()), errors, fetchedAt: now(),
          rawByProject: new Map(raw.map((r) => [r.identifier, r])),
        };
        lastError = null;
        lastFailureAt = 0;
      } catch (err) {
        lastError = err.message;
        lastFailureAt = now();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  /** Returns { configured, snapshot|null, errors, fetchedAt, stale, error }. */
  async function get() {
    const cfg = settings(env);
    if (!cfg.baseUrl || !cfg.apiKey || typeof fetchImpl !== 'function') {
      return { configured: false, snapshot: null, errors: [], fetchedAt: null, stale: false, error: null };
    }
    const backingOff = lastFailureAt && now() - lastFailureAt < FAILURE_BACKOFF_MS;
    if (!cache) { if (!backingOff) await refresh(); }
    else if (now() - cache.fetchedAt > ttlMs && !backingOff) refresh(); // background; serve what we have
    return {
      configured: true,
      snapshot: cache?.snapshot || null,
      errors: cache?.errors || [],
      fetchedAt: cache?.fetchedAt || null,
      stale: !!cache && (lastError !== null || now() - cache.fetchedAt > ttlMs),
      error: lastError,
    };
  }

  let warmTimer = null;

  function start(intervalMs = Math.max(1000, Math.floor(ttlMs * 0.8))) {
    const cfg = settings(env);
    if (!cfg.baseUrl || !cfg.apiKey || typeof fetchImpl !== 'function') return null;
    if (warmTimer) return warmTimer;
    refresh();
    warmTimer = setInterval(() => {
      const backingOff = lastFailureAt && now() - lastFailureAt < FAILURE_BACKOFF_MS;
      if (!backingOff) refresh();
    }, intervalMs);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();
    return warmTimer;
  }

  function stop() {
    if (warmTimer) {
      clearInterval(warmTimer);
      warmTimer = null;
    }
  }

  function getSprintMarkersForRepo(repoSlug, range = {}) {
    const cfg = settings(env);
    if (!cfg.baseUrl || !cfg.apiKey || typeof fetchImpl !== 'function') return [];
    const backingOff = lastFailureAt && now() - lastFailureAt < FAILURE_BACKOFF_MS;
    if (!cache) {
      if (!backingOff) refresh(); // warm in background; never block /code-health
      return [];
    }
    if (now() - cache.fetchedAt > ttlMs && !backingOff) refresh();
    const id = matchProjectIdentifier(cache.rawByProject, repoSlug);
    if (!id) return [];
    return buildSprintMarkers(cache.rawByProject.get(id), { ...range, now: now() });
  }

  return { get, getSprintMarkersForRepo, refresh, start, stop };
}

module.exports = {
  createPlaneClient,
  buildSnapshot,
  buildSprintMarkers,
  listAll,
  settings,
  weekStart,
  DEFAULT_PROJECTS,
  GROUPS,
  PLANE_TO_REPO,
  REPO_TO_PLANE,
  MAX_SPRINT_MARKERS,
};
