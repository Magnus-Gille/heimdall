'use strict';

// Isolated, loopback-only preview of / and /code-health: the real app, routes and
// CSP over a temporary database filled with sample readings. Nothing is collected
// and no network source is contacted.
//   PORT=4177 node scripts/console-ui-demo.js [nominal|caution|fault]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mode = ['nominal', 'fault'].includes(process.argv[2]) ? process.argv[2] : 'caution';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-console-demo-'));
process.env.HOME = path.join(tempRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.HEIMDALL_CONFIG_PATH = path.join(tempRoot, 'no-config.json');
process.env.GRIMNIR_SERVICES_JSON = path.join(tempRoot, 'no-services.json');

const MIN = 60000;
const HR = 3600000;
const DAY = 86400000;
const now = Date.now();
const iso = (t) => new Date(t).toISOString();

// [host, label, always on, temp, cpu, burst, ram, gaps as hours ago]
const HOSTS = [
  ['huginmunin', true, 47, 16, 46, 61, [[4.9, 4.6], [100, 98.4]]],
  ['nas', true, 40, 5, 24, 34, [[96.6, 96.1]]],
  ['orin', true, 52, 24, 58, 48, [[9.75, 7.85], [62, 60.4]]],
  ['m5', true, 38, 9, 88, 73, []],
  ['laptop', false, 43, 12, 52, 55, [[1.9, 0], [19.5, 10.2], [43, 34], [67.5, 58], [92, 82.5], [116, 106], [141, 130]]],
];
const PROJECTS = [
  ['SAGA', 'sagascript', 115, 6, [9, 14, 11, 18, 22, 16, 13, 19], [62, 48, 7]], ['INFER', 'gille-inference', 75, 9, [21, 34, 28, 31, 40, 26, 37, 29], [71, 64, 5]],
  ['MUNIN', 'munin-memory', 48, 4, [12, 9, 16, 14, 8, 19, 11, 15], [44, 64, 5]], ['BROKKR', 'brokkr', 32, 3, [6, 8, 4, 9, 11, 7, 5, 8]],
  ['HUGIN', 'hugin', 20, 2, [17, 12, 9, 14, 6, 8, 4, 3]], ['CCONF', 'claude-config', 18, 1, [1, 3, 2, 4, 3, 2, 5, 2]],
  ['GRIM', 'grimnir', 15, 2, [11, 7, 9, 6, 13, 8, 10, 6], [80, 64, 5]], ['SWARM', 'agent-swarm-evaluation', 9, 0, [0, 1, 3, 2, 0, 1, 1, 0]],
  ['HEIM', 'heimdall', 8, 3, [2, 4, 3, 5, 7, 4, 6, 9], [37, 50, 6]], ['MIMIR', 'mimir', 8, 1, [3, 2, 1, 4, 2, 0, 1, 2]],
  ['SKULD', 'skuld', 3, 0, [1, 0, 2, 0, 1, 0, 1, 0]], ['RATA', 'ratatoskr', 2, 0, [2, 1, 0, 3, 1, 0, 1, 1]],
];

const plane = require('../src/plane');
const thisWeek = plane.weekStart(now);
plane.createPlaneClient = () => ({
  get: async () => ({
    configured: true, stale: false, errors: [], fetchedAt: iso(now), error: null,
    snapshot: {
      totals: null, cycles: [], modules: [], weekly: [],
      projects: PROJECTS.map(([identifier, name, open, started, weekly, cycle]) => {
        const closed30d = weekly.slice(4).reduce((a, b) => a + b, 0) + Math.round(weekly[3] * 0.29);
        return {
          identifier, name, open, total: open + weekly.reduce((a, b) => a + b, 0), pct: 0, groups: { started, unstarted: 0, backlog: open - started, completed: 0, cancelled: 0 },
          closed7d: weekly[7], closed30d, runratePerWeek: Number((closed30d / 30 * 7).toFixed(1)),
          weekly: weekly.map((closed, i) => ({ weekStart: thisWeek - (7 - i) * 7 * DAY, closed })),
          activeCycle: cycle ? { name: 'Sample cycle', pct: cycle[0], elapsedPct: cycle[1], daysLeft: cycle[2] } : null,
        };
      }),
    },
  }),
});

const { openDatabase, recordFleetPush, upsertFleetHostConfig, upsertServiceSnapshot, insertServiceVersion, insertMetric, createAlert } = require('../src/db');
const { EXPECTED_SLOTS } = require('../src/code-health/registry');
const { buildApp } = require('../src/server');

function noise(seed, x) {
  const h = (i) => { const s = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453; return s - Math.floor(s); };
  const i = Math.floor(x);
  const u = x - i;
  const w = u * u * (3 - 2 * u);
  return h(i) * (1 - w) + h(i + 1) * w;
}

const db = openDatabase(path.join(tempRoot, 'preview.sqlite'));
function push(n, t) {
  const [hostname, , temp, cpu, burst, ram] = HOSTS[n];
  const x = t / HR;
  const load = Math.max(1, Math.min(99, cpu + burst * noise(n * 9, x / 1.7) ** 3.2 + 7 * (noise(n * 9 + 1, x * 5.1) - 0.5)));
  recordFleetPush(db, {
    hostname, cpu_pct: load, ram_used_pct: ram + 16 * (noise(n * 9 + 2, x / 6) - 0.5), ram_used_mb: 2100, ram_total_mb: 4096,
    temp_cpu_c: temp + 0.27 * load + 4 * (noise(n * 9 + 3, x / 9) - 0.5), uptime_s: 86400,
  }, iso(t));
}
db.transaction(() => {
  HOSTS.forEach(([hostname, alwaysOn, , , , , gaps], n) => {
    upsertFleetHostConfig(db, { hostname, label: hostname, role: null, always_on: alwaysOn });
    for (let t = now - 6.9 * DAY; t <= now; t += (now - t > DAY ? 10 : 3) * MIN) {
      const ago = (now - t) / HR;
      if (gaps.some(([a, b]) => ago <= a && ago > b) || (gaps[0]?.[1] === 0 && ago === 0)) continue;
      push(n, t);
    }
  });
  const services = ['munin-memory', 'mimir', 'hugin', 'heimdall', 'ratatoskr', 'm5-gateway'];
  services.forEach((service) => {
    const status = mode === 'fault' && service === 'mimir' ? 'fail' : 'pass';
    upsertServiceSnapshot(db, { service, kind: service === 'm5-gateway' ? 'inference' : 'http-service', status, reachable: true, source: 'descriptor', fetchedAt: iso(now), descriptor: { service: { name: service }, kind: 'http-service', status } });
  });
  const behind = mode === 'nominal' ? {} : { hugin: 4, ratatoskr: 2, mimir: 1 };
  services.slice(0, 5).forEach((s) => insertServiceVersion(db, iso(now), s, 'control-node', 'f27a6d0', behind[s] ? '9c1e04b' : 'f27a6d0', behind[s] || 0, behind[s] ? 'drift' : 'up-to-date'));
  if (mode !== 'nominal') {
    createAlert(db, 'nas', 'disk', 'warning', 'Disk 86% used', 'Limit is 85%');
    createAlert(db, 'orin', 'fleet', 'warning', 'Back after 1h 54m offline', '');
  }
  if (mode === 'fault') createAlert(db, 'nas', 'service', 'critical', 'mimir health check failing', '');
  for (const host of ['control-node', 'nas']) insertMetric(db, iso(now), host, 'cpu_temp', 50, 'C');
  insertMetric(db, iso(now), 'm5', 'inference_healthy', 1, null);
  require('../src/nas-state').getState(db);   // creates the state row
  db.prepare("UPDATE nas_state SET state = 'healthy' WHERE id = 1").run();
  insertMetric(db, iso(now), 'control-node', 'collector_success', 1, null);
  insertMetric(db, iso(now), 'nas', 'collector_probe_nas', 1, null);
  insertMetric(db, iso(now), 'control-node', 'collector_last_run', now / 1000, 's');
})();
// Awake hosts keep reporting, as the real agent does every 30 seconds.
const beat = () => HOSTS.forEach((h, n) => { if (h[6][0]?.[1] !== 0) push(n, Date.now()); });
beat();
const heart = setInterval(beat, 30000);

// Weekly code-health samples in the stored payload format.
const WEEKS = 13;
const line = (a, b, i, wobble) => Math.round(a + (b - a) * i / (WEEKS - 1) + wobble * (noise(a, i * 1.7) - 0.5));
function payload(metric, i) {
  if (metric === 'complex_functions') return { threshold: 10, eligible_functions: 1906, above_threshold_functions: line(54, 42, i, 2) };
  if (metric === 'unused_candidates') return { graph_status: 'unqualified', candidate_count: line(31, 17, i, 3), validated_count: 0, false_positive_count: 0, uncertain_count: 17 };
  if (metric === 'coverage') return { measure: 'lines', covered: line(7914, 8412, i, 90), eligible: 11848, source_inventory: 'exported-only' };
  if (metric === 'ci_first_attempt') { const ok = line(40, 44, i, 5); return { expected_run_count: 50, window_start: iso(now - 28 * DAY), window_end: iso(now), runs: Array.from({ length: 50 }, (_, n) => ({ overall_conclusion: n < ok ? 'success' : 'failure' })) }; }
  return { survey_complete: true, eligible_releases: 4, regressions: Array.from({ length: [0, 0, 1, 1, 0, 0, 0, 2, 1, 1, 0, 1, 1][i] }, () => ({})) };
}
function history(repoName, days) {
  const repo = EXPECTED_SLOTS.get(repoName);
  return {
    since: iso(now - days * DAY), as_of: iso(now), retention_months: 6,
    slots: repo.slots.map((slot) => {
      const off = repoName === 'sagascript' && ['unused_candidates', 'confirmed_regressions'].includes(slot.metric);
      const points = Array.from({ length: WEEKS }, (_, i) => ({
        kind: 'snapshot', snapshot_id: `ref:demo-${slot.metric}-${slot.scope || 'repo'}-${i}`, commit: (0x1b0e7ac9 + i * 0x0d3f51b7).toString(16).padStart(8, '0').slice(-8).repeat(5), observed_at: iso(now - (WEEKS - 1 - i) * 7 * DAY - HR), collected_at: iso(now - (WEEKS - 1 - i) * 7 * DAY),
        metric: slot.metric, status: off ? 'unsupported' : 'measured', current_status: off ? 'unsupported' : 'measured', reason: off ? 'unsupported-tool' : null, unit: slot.metric === 'coverage' ? 'lines' : 'items',
        tool: { name: 'sample', version: '1.0' }, feature_refs: [], series_key: slot.metric === 'unused_candidates' && i < 5 ? 'scanner-1' : 'scanner-2', payload: off ? null : payload(slot.metric, i), superseded: false,
      })).filter((p) => Date.parse(p.observed_at) >= now - days * DAY);
      return { ...slot, latest: points[points.length - 1], points };
    }),
  };
}

const { app } = buildApp(db, {
  runtimeRoot: path.resolve(__dirname, '..'), grimnirPath: path.join(tempRoot, 'no-nodes.json'),
  codeHealth: {
    objectiveEnabled: true, objectiveConfigured: true,
    providers: {
      getObjectiveHistory: async (_db, { repoName, days }) => history(repoName, days),
      readObjectiveSourceState: () => ({ status: 'committed', last_attempt_at: iso(now), last_success_at: iso(now), last_error_code: null }),
      readSubjectiveEvidence: async () => ({ records: [], contextRecords: [], aggregate: {}, collection: { status: 'fixture' } }),
      resolveEvidenceRefs: async () => ({}),
    },
    subjectiveConfigForRepo: (repoName) => ({ enabled: false, repoName }),
  },
});

const stop = async () => { clearInterval(heart); await app.close(); db.close(); fs.rmSync(tempRoot, { recursive: true, force: true }); };
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop().finally(() => process.exit(0)); });
app.listen({ host: '127.0.0.1', port: Number(process.env.PORT || 4177) })
  .then((address) => console.log(`Sample data (${mode}): ${address}/  and  ${address}/code-health?repo=gille-inference`))
  .catch((error) => { console.error('Preview failed to start:', error.message); stop().finally(() => { process.exitCode = 1; }); });
