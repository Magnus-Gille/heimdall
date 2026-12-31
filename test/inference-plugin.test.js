'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const M5 = require('../src/m5');
const { getPlugin, listPlugins } = require('../src/plugins');
const {
  renderPanel, buildM5Descriptor, m5Snapshot, viewOf, M5_PANELS,
} = require('../src/plugins/inference');

// Build a fake m5 module: real pure helpers, overridable fetchers (fetchLedger
// has no _fetch seam, so the data layer is swapped here rather than at fetch).
function fakeM5(overrides = {}) {
  return { ...M5, ...overrides };
}
const DESCRIPTOR = { service: { instance_id: 'm5' }, links: { ledger: 'http://m5.local:8080/ledger' } };

describe('inference plugin registry', () => {
  it('resolves the inference plugin and exposes its css', () => {
    const p = getPlugin('inference');
    assert.ok(p);
    assert.equal(p.name, 'inference');
    assert.equal(p.css, '/css/inference.css');
    assert.equal(typeof p.renderPanel, 'function');
  });

  it('returns null for unknown / invalid plugin names', () => {
    assert.equal(getPlugin('nope'), null);
    assert.equal(getPlugin(''), null);
    assert.equal(getPlugin(null), null);
    assert.ok(listPlugins().some((p) => p.name === 'inference'));
  });
});

describe('inference plugin — descriptor & snapshot', () => {
  it('builds the M5 descriptor with the five focused operator panels', () => {
    const d = buildM5Descriptor({ gatewayUrl: 'http://m5.local:8080/', status: 'pass' });
    assert.equal(d.kind, 'inference');
    assert.equal(d.service.name, 'm5-gateway');
    assert.equal(d.service.instance_id, 'm5');
    assert.equal(d.status, 'pass');
    assert.equal(d.panels.length, 5);
    assert.deepEqual(d.panels.map((p) => p.view), ['overview', 'host-memory', 'services', 'queue', 'models']);
    assert.ok(d.panels.every((p) => p.plugin === 'inference' && typeof p.view === 'string'));
    // trailing slash on the base must not double up in the link
    assert.equal(d.links.ledger, 'http://m5.local:8080/ledger');
    assert.equal(d.links.health, 'http://m5.local:8080/healthz');
    assert.equal(d.links.metrics, 'http://m5.local:8080/metrics');
    assert.equal(d.links.operations, 'http://m5.local:8080/ops/summary');
    assert.equal(d.links.queue, 'http://m5.local:8080/ops/queue');
  });

  it('m5Snapshot derives status from the collected inference_healthy metric', () => {
    const getLatestMetrics = () => [{ metric: 'inference_healthy', value: 1 }];
    const snap = m5Snapshot({}, { getLatestMetrics, now: 0 });
    assert.equal(snap.service, 'm5-gateway');
    assert.equal(snap.kind, 'inference');
    assert.equal(snap.status, 'pass');
    assert.equal(snap.reachable, true);
    assert.equal(snap.source, 'plugin');
    assert.equal(snap.descriptor.panels.length, 5);
  });

  it('m5Snapshot reports unreachable / null status before any metric exists', () => {
    const snap = m5Snapshot({}, { getLatestMetrics: () => [], now: 0 });
    assert.equal(snap.status, null);
    assert.equal(snap.reachable, false);
    assert.ok(/no inference metrics/.test(snap.error));
  });

  it('m5Snapshot maps inference_healthy=0 to fail', () => {
    const snap = m5Snapshot({}, { getLatestMetrics: () => [{ metric: 'inference_healthy', value: 0 }], now: 0 });
    assert.equal(snap.status, 'fail');
    assert.equal(snap.reachable, true);
  });

  it('viewOf prefers explicit view, falls back to the m5- id prefix', () => {
    assert.equal(viewOf({ view: 'usage', id: 'm5-usage' }), 'usage');
    assert.equal(viewOf({ id: 'm5-capability-map' }), 'capability-map');
    assert.equal(viewOf({}), null);
  });
});

describe('inference plugin — minimal operator view', () => {
  const panel = (view) => M5_PANELS.find((p) => p.view === view);

  it('host-memory: renders CPU, RAM, CMA, GPU GTT, and zero OOM kills from latest fleet push', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:30.000Z',
      cpu_pct: 42.5,
      load_1: 3.12,
      load_5: 2.45,
      load_15: 1.98,
      temp_cpu_c: 61.3,
      ram_total_mb: 131072,
      ram_used_mb: 40960,
      ram_used_pct: 31.3,
      extra: JSON.stringify({
        gpu_mem_used_bytes: 33120329728,
        gpu_mem_total_bytes: 107374182400,
        mem_available_bytes: 90 * (1024 ** 3),
        cma_free_bytes: 512 * (1024 ** 2),
        oom_kill_count: 0,
      }),
    };
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: (_db, host) => (host === 'm5' ? row : null),
      now,
    });
    assert.ok(html.includes('Host memory &amp; GPU'));
    assert.ok(html.includes('Live · just now'));
    assert.ok(html.includes('42.5%'));
    assert.ok(html.includes('load 3.12 · 2.45 · 1.98 · 61.3°C'));
    assert.ok(html.includes('40.0 GiB / 128.0 GiB'));
    assert.ok(html.includes('90.0 GiB available'));
    assert.ok(html.includes('CMA 0.5 GiB free'));
    assert.ok(html.includes('30.8 GiB / 100.0 GiB'));
    assert.ok(html.includes('30.8% allocated'));
    assert.ok(html.includes('aria-label="GPU GTT memory usage"'));
    assert.ok(html.includes('No OOM kills since boot'));
    assert.ok(!html.includes('is-oom-crit'));
  });

  it('host-memory: highlights non-zero OOM kills and marks stale pushes', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:55:00.000Z', // 5m ago -> stale
      cpu_pct: 88,
      ram_total_mb: 131072,
      ram_used_mb: 120000,
      ram_used_pct: 91.6,
      extra: JSON.stringify({
        gpu_mem_used_bytes: 95 * (1024 ** 3),
        gpu_mem_total_bytes: 100 * (1024 ** 3),
        oom_kill_count: 3,
      }),
    };
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('Stale · 5m ago'));
    assert.ok(html.includes('is-oom-crit'));
    assert.ok(html.includes('▲ 3'));
    assert.ok(html.includes('3 OOM kills since boot'));
    assert.ok(html.includes('m5-mem-fill is-crit'));
  });

  it('host-memory: shows honest missing-agent state when GPU/OOM fields are absent or extra is malformed', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:45.000Z',
      cpu_pct: 12.0,
      ram_total_mb: 131072,
      ram_used_mb: 32768,
      ram_used_pct: 25.0,
      extra: '{not-json',
    };
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('12.0%'));
    assert.ok(html.includes('32.0 GiB / 128.0 GiB'));
    assert.ok(html.includes('Not reported yet — update M5 fleet agent'));
    assert.ok(html.includes('Extended GPU/OOM counters are not present'));
  });

  it('host-memory: shows honest empty state when no fleet push exists yet', async () => {
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => null,
    });
    assert.ok(html.includes('No telemetry'));
    assert.ok(html.includes('No fleet metrics received yet'));
    assert.ok(html.includes('m5'));
  });

  it('services: renders active summary, scopes, memory, uptime, restarts, and expandable details > 20', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const services = Array.from({ length: 24 }, (_, i) => ({
      unit: `svc-${String(i).padStart(2, '0')}.service`,
      scope: i === 0 ? 'user' : 'system',
      state: 'active',
      sub_state: 'running',
      memory_bytes: (i === 0 ? 2 : 0.05) * (1024 ** 3) + (i * 1024 * 1024),
      started_at: '2026-12-29T10:00:00.000Z',
      restarts: i === 1 ? 2 : 0,
    }));
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:45.000Z',
      extra: JSON.stringify({ services, unproxied_model_servers: [] }),
    };
    const html = await renderPanel(panel('services'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('Running services'));
    assert.ok(html.includes('Live · just now'));
    assert.ok(html.includes('<strong>24</strong> active'));
    assert.ok(html.includes('tracked memory'));
    assert.ok(html.includes('svc-00.service'));
    assert.ok(html.includes('usr'));
    assert.ok(html.includes('sys'));
    assert.ok(html.includes('2.0 GiB'));
    assert.ok(html.includes('2h 0m'));
    assert.ok(html.includes('Show 4 more services'));
    assert.ok(!html.includes('role="alert"'));
  });

  it('services: shows warning banners for unproxied model servers, failed services, and restart loops and escapes HTML', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:30.000Z',
      extra: JSON.stringify({
        services: [
          {
            unit: 'ok.service',
            scope: 'system',
            state: 'active',
            sub_state: 'running',
            memory_bytes: 512 * (1024 ** 2),
            started_at: '2026-12-29T11:00:00.000Z',
            restarts: 0,
          },
          {
            unit: '<b>loop.service</b>',
            scope: 'user',
            state: 'active',
            sub_state: 'auto-restart',
            memory_bytes: 64 * (1024 ** 2),
            started_at: '2026-12-29T11:59:20.000Z',
            restarts: 6,
          },
          {
            unit: 'bad.service',
            scope: 'system',
            state: 'failed',
            sub_state: 'failed',
            memory_bytes: null,
            started_at: null,
            restarts: 1,
          },
        ],
        unproxied_model_servers: [
          { comm: 'llama-server', memory_bytes: 4 * (1024 ** 3), unit: '<script>x</script>' },
        ],
      }),
    };
    const html = await renderPanel(panel('services'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('Unproxied model server detected:'));
    assert.ok(html.includes('llama-server'));
    assert.ok(html.includes('4.0 GiB'));
    assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;') && !html.includes('<script>x</script>'));
    assert.ok(html.includes('Service failure detected:'));
    assert.ok(html.includes('bad.service'));
    assert.ok(html.includes('&lt;b&gt;loop.service&lt;/b&gt;') && !html.includes('<b>loop.service</b>'));
    assert.ok(html.includes('▲ 6'));
    assert.ok(html.indexOf('bad.service') < html.indexOf('ok.service'), 'failed services render before healthy');
    assert.ok(html.indexOf('loop.service') < html.indexOf('ok.service'), 'restart-loop services render before healthy');
  });

  it('services: shows honest empty state when fleet push has no services yet', async () => {
    const empty = await renderPanel(panel('services'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => null,
    });
    assert.ok(empty.includes('Not reported yet — update M5 fleet agent'));

    const oldAgent = await renderPanel(panel('services'), {
      db: {},
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => ({
        hostname: 'm5',
        received_at: '2026-12-29T11:59:30.000Z',
        extra: JSON.stringify({ oom_kill_count: 0 }),
      }),
      now: Date.parse('2026-12-29T12:00:00.000Z'),
    });
    assert.ok(oldAgent.includes('Not reported'));
    assert.ok(oldAgent.includes('Not reported yet — update M5 fleet agent'));
  });

  it('host-memory: renders resident models and calm GPU attribution from /models/residency', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:30.000Z',
      cpu_pct: 20,
      ram_total_mb: 131072,
      ram_used_mb: 40960,
      ram_used_pct: 31.3,
      extra: JSON.stringify({
        gpu_mem_used_bytes: 33120329728,
        gpu_mem_total_bytes: 107374182400,
        oom_kill_count: 0,
      }),
    };
    const m5 = fakeM5({
      fetchResidency: async () => ({
        residency: {
          models: [{
            model: 'qwen3-30b-instruct',
            state: 'ready',
            ttl: 1800,
            activityState: 'idle',
            activeCount: 0,
            lastUseTs: now - (8 * 60 * 1000),
          }],
          gpuAttribution: {
            status: 'attributed',
            unattributedGpuBytes: 33120329728,
            unattributedGpuBytesMin: 0,
            residentPeakBytes: 37580963840,
            baselineBytes: 4294967296,
            inUseWhileNothingResident: false,
            exceedsBaseline: false,
            mayExceedBaseline: true,
          },
          oom: { status: 'available', oomKillCount: 0 },
        },
      }),
    });
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      m5,
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('Within resident estimate (peak 35.0 GiB)'));
    assert.ok(html.includes('m5-host-attribution is-ok'));
    assert.ok(!html.includes('is-gpu-warn'));
    assert.ok(html.includes('Resident models'));
    assert.ok(html.includes('1 loaded'));
    assert.ok(html.includes('qwen3-30b-instruct'));
    assert.ok(html.includes('ready · idle · TTL 30m · used 8m ago'));
  });

  it('host-memory: warns on exceedsBaseline GPU attribution', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:30.000Z',
      cpu_pct: 55,
      ram_total_mb: 131072,
      ram_used_mb: 65536,
      ram_used_pct: 50,
      extra: JSON.stringify({
        gpu_mem_used_bytes: 50 * (1024 ** 3),
        gpu_mem_total_bytes: 100 * (1024 ** 3),
        oom_kill_count: 0,
      }),
    };
    const m5 = fakeM5({
      fetchResidency: async () => ({
        residency: {
          models: [{
            model: '<b>x</b>',
            state: 'loading',
            ttl: 45,
            activityState: 'active',
            activeCount: 2,
            lastUseTs: null,
          }],
          gpuAttribution: {
            status: 'attributed',
            unattributedGpuBytes: 12.5 * (1024 ** 3),
            unattributedGpuBytesMin: 8 * (1024 ** 3),
            residentPeakBytes: 35 * (1024 ** 3),
            baselineBytes: 4 * (1024 ** 3),
            inUseWhileNothingResident: false,
            exceedsBaseline: true,
            mayExceedBaseline: true,
          },
          oom: { status: 'available', oomKillCount: 0 },
        },
      }),
    });
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      m5,
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('is-gpu-warn'));
    assert.ok(html.includes('m5-host-attribution is-warn'));
    assert.ok(html.includes('Unaccounted GPU: 12.5 GiB (exceeds baseline)'));
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;') && !html.includes('<b>x</b>'));
    assert.ok(html.includes('loading · active (2) · TTL 45s'));
  });

  it('host-memory: warns on inUseWhileNothingResident and shows No models resident', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:30.000Z',
      cpu_pct: 5,
      ram_total_mb: 131072,
      ram_used_mb: 20480,
      ram_used_pct: 15.6,
      extra: JSON.stringify({
        gpu_mem_used_bytes: 16 * (1024 ** 3),
        gpu_mem_total_bytes: 100 * (1024 ** 3),
        oom_kill_count: 0,
      }),
    };
    const m5 = fakeM5({
      fetchResidency: async () => ({
        residency: {
          models: [],
          gpuAttribution: {
            status: 'attributed',
            unattributedGpuBytes: 16 * (1024 ** 3),
            unattributedGpuBytesMin: 16 * (1024 ** 3),
            residentPeakBytes: 0,
            baselineBytes: 4 * (1024 ** 3),
            inUseWhileNothingResident: true,
            exceedsBaseline: true,
            mayExceedBaseline: true,
          },
          oom: { status: 'available', oomKillCount: 0 },
        },
      }),
    });
    const html = await renderPanel(panel('host-memory'), {
      db: {},
      m5,
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.ok(html.includes('is-gpu-warn'));
    assert.ok(html.includes('GPU in use with no resident models (16.0 GiB)'));
    assert.ok(html.includes('No models resident'));
  });

  it('host-memory: degrades gracefully when fetchResidency is absent, errors, or throws', async () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-29T11:59:30.000Z',
      cpu_pct: 10,
      ram_total_mb: 131072,
      ram_used_mb: 32768,
      ram_used_pct: 25,
      extra: JSON.stringify({
        gpu_mem_used_bytes: 32 * (1024 ** 3),
        gpu_mem_total_bytes: 100 * (1024 ** 3),
        oom_kill_count: 0,
      }),
    };
    for (const m5 of [
      {},
      fakeM5({ fetchResidency: async () => ({ error: 'residency HTTP 503' }) }),
      fakeM5({ fetchResidency: async () => { throw new Error('boom'); } }),
    ]) {
      const html = await renderPanel(panel('host-memory'), {
        db: {},
        m5,
        descriptor: DESCRIPTOR,
        getLatestFleetMetric: () => row,
        now,
      });
      assert.ok(html.includes('Host memory &amp; GPU'));
      assert.ok(html.includes('32.0 GiB / 100.0 GiB'));
      assert.ok(!html.includes('m5-resident'));
      assert.ok(!html.includes('m5-host-attribution'));
    }
  });

  it('overview: shows live state and the three basic usage answers', async () => {
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchOperations: async () => ({ summary: {
        generatedAt: '2026-08-17T12:00:00.000Z', activeRequests: 1,
        lastUsedAt: '2026-08-17T11:55:00.000Z',
        last24Hours: { requests: 3, requestTimeMs: 125_000 },
        last24HoursByTier: {
          owner: { requests: 2, requestTimeMs: 100_000 },
          guest: { requests: 1, requestTimeMs: 25_000 },
          other: { requests: 0, requestTimeMs: 0 },
        },
        last7Days: { requests: 9, requestTimeMs: 500_000 },
        daily: [
          { date: '2026-08-17', requests: 3, requestTimeMs: 125_000 },
          { date: '2026-08-16', requests: 0, requestTimeMs: 0 },
        ],
      } }),
    });
    const html = await renderPanel(panel('overview'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('Online'));
    assert.ok(html.includes('1 request running'));
    assert.ok(html.includes('3'));
    assert.ok(html.includes('2m 5s'));
    assert.ok(html.includes('5m ago'));
    assert.ok(html.includes('You vs guests'));
    assert.ok(html.includes('You</span><strong>2 requests'));
    assert.ok(html.includes('Guests</span><strong>1 request'));
    assert.ok(html.includes('67%'), 'request-share comparison is explicit');
    assert.ok(html.indexOf('2026-08-17') < html.indexOf('2026-08-16'), 'newest day renders first');
    assert.ok(html.includes('No activity'), 'zero days are explicit rather than looking like missing data');
    assert.ok(!html.includes('Direct inference vs harness delegation'), 'omits workload-surface split cleanly when absent from older gateways');
  });

  it('overview: renders 24h and 7d direct inference vs harness delegation split when present', async () => {
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchOperations: async () => ({ summary: {
        generatedAt: '2026-12-29T12:00:00.000Z', activeRequests: 0,
        lastUsedAt: '2026-12-29T11:50:00.000Z',
        last24Hours: { requests: 5, requestTimeMs: 360_000 },
        last24HoursByTier: {
          owner: { requests: 5, requestTimeMs: 360_000 },
          guest: { requests: 0, requestTimeMs: 0 },
          other: { requests: 0, requestTimeMs: 0 },
        },
        last24HoursBySurface: {
          directApi: { requests: 2, requestTimeMs: 90_000 },
          mcp: { requests: 1, requestTimeMs: 30_000 },
          delegate: { requests: 1, requestTimeMs: 60_000 },
          harness: { requests: 1, requestTimeMs: 180_000 },
        },
        last7Days: { requests: 10, requestTimeMs: 900_000 },
        last7DaysBySurface: {
          directApi: { requests: 3, requestTimeMs: 150_000 },
          mcp: { requests: 1, requestTimeMs: 30_000 },
          delegate: { requests: 2, requestTimeMs: 120_000 },
          harness: { requests: 4, requestTimeMs: 600_000 },
        },
        daily: [
          { date: '2026-12-29', requests: 5, requestTimeMs: 360_000 },
        ],
      } }),
    });
    const html = await renderPanel(panel('overview'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('Direct inference vs harness delegation'));
    assert.ok(html.includes('Last 24 hours: direct inference 60%, harness delegation 40%'));
    assert.ok(html.includes('Direct inference</span><strong>3 requests (60%)</strong>'));
    assert.ok(html.includes('2m request time · API 2 · MCP 1'));
    assert.ok(html.includes('Harness delegation</span><strong>2 requests (40%)</strong>'));
    assert.ok(html.includes('4m request time · Delegate 1 · Harness 1'));
    assert.ok(html.includes('Last 7 days: direct inference 40%, harness delegation 60%'));
    assert.ok(html.includes('Direct inference</span><strong>4 requests (40%)</strong>'));
    assert.ok(html.includes('3m request time · API 3 · MCP 1'));
    assert.ok(html.includes('Harness delegation</span><strong>6 requests (60%)</strong>'));
    assert.ok(html.includes('12m request time · Delegate 2 · Harness 4'));
  });

  it('overview: handles zero-request workload-surface windows cleanly', async () => {
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchOperations: async () => ({ summary: {
        generatedAt: '2026-12-29T12:00:00.000Z', activeRequests: 0,
        lastUsedAt: null,
        last24Hours: { requests: 0, requestTimeMs: 0 },
        last24HoursByTier: {
          owner: { requests: 0, requestTimeMs: 0 },
          guest: { requests: 0, requestTimeMs: 0 },
          other: { requests: 0, requestTimeMs: 0 },
        },
        last24HoursBySurface: {
          directApi: { requests: 0, requestTimeMs: 0 },
          mcp: { requests: 0, requestTimeMs: 0 },
          delegate: { requests: 0, requestTimeMs: 0 },
          harness: { requests: 0, requestTimeMs: 0 },
        },
        last7Days: { requests: 2, requestTimeMs: 45_000 },
        last7DaysBySurface: {
          directApi: { requests: 0, requestTimeMs: 0 },
          mcp: { requests: 0, requestTimeMs: 0 },
          delegate: { requests: 0, requestTimeMs: 0 },
          harness: { requests: 2, requestTimeMs: 45_000 },
        },
        daily: [],
      } }),
    });
    const html = await renderPanel(panel('overview'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('Last 24 hours: direct inference 0%, harness delegation 0%'));
    assert.ok(html.includes('No requests'));
    assert.ok(html.includes('Last 7 days: direct inference 0%, harness delegation 100%'));
    assert.ok(html.includes('Harness delegation</span><strong>2 requests (100%)</strong>'));
    assert.ok(html.includes('45s request time · Delegate 0 · Harness 2'));
  });

  it('overview: keeps live health separate from usage-data availability', async () => {
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchOperations: async () => ({ error: 'operations HTTP 503' }),
    });
    const html = await renderPanel(panel('overview'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('Online'));
    assert.ok(html.includes('Usage data unavailable'));
    assert.ok(html.includes('503'));
  });

  it('overview: renders live projects & queue prominently between gauges and 24h totals, with guest anonymity', async () => {
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchResidency: async () => ({ error: 'off' }),
      fetchModels: async () => ({ error: 'off' }),
      fetchOperations: async () => ({ summary: {
        generatedAt: '2026-12-31T11:00:00.000Z', activeRequests: 3,
        lastUsedAt: '2026-12-31T11:00:00.000Z',
        last24Hours: { requests: 125, requestTimeMs: 8_085_000 },
        last24HoursByTier: {
          owner: { requests: 120, requestTimeMs: 7_500_000 },
          guest: { requests: 5, requestTimeMs: 585_000 },
          other: { requests: 0, requestTimeMs: 0 },
        },
        liveActivity: {
          active: [
            { tier: 'owner', client: 'gille-inference', model: 'thinkingless', route: '/v1/chat/completions', elapsedMs: 14_000 },
            { tier: 'owner', client: 'munin-memory', model: 'thinkingless', route: '/v1/chat/completions', elapsedMs: 4_000 },
            { tier: 'guest', client: 'MUST-NOT-LEAK', model: 'thinkingless', route: '/v1/chat/completions', elapsedMs: 9_000 },
            { tier: 'owner', client: null, model: 'qwen4-35b-a3b', route: '/v1/chat/completions', elapsedMs: 72_000 },
          ],
          waiting: [
            { tier: 'owner', client: 'mariefred-lidar', model: null, route: '/v1/chat/completions', waitMs: 3_000 },
            { tier: 'guest', client: 'HIDDEN-GUEST', model: 'thinkingless', route: '/v1/chat/completions', waitMs: 5_000 },
          ],
        },
        last24HoursByClient: [
          { client: 'gille-inference', requests: 100, totalTokens: 1_200_000, activeMs: 8_040_000 },
          { client: 'munin-memory', requests: 1, totalTokens: 850, activeMs: 45_000 },
        ],
        last7Days: { requests: 200, requestTimeMs: 10_000_000 },
        daily: [{ date: '2026-12-31', requests: 125, requestTimeMs: 8_085_000 }],
      } }),
    });
    const html = await renderPanel(panel('overview'), { m5, descriptor: DESCRIPTOR });
    const gaugesIdx = html.indexOf('m5-cockpit-strip');
    const liveIdx = html.indexOf('Live projects &amp; queue');
    const totalsIdx = html.indexOf('m5-essentials');
    const activityIdx = html.indexOf('Last 7 days');
    assert.ok(gaugesIdx > -1 && liveIdx > gaugesIdx, 'live projects block renders after circular gauges');
    assert.ok(totalsIdx > liveIdx && activityIdx > totalsIdx, 'live projects block renders before 24h totals and daily bars');

    assert.ok(html.includes('ON GPU NOW'));
    assert.ok(html.includes('gille-inference') && html.includes('thinkingless') && html.includes('14s'));
    assert.ok(html.includes('munin-memory') && html.includes('4s'));
    assert.ok(html.includes('<strong>guest</strong>') && html.includes('9s'));
    assert.ok(html.includes('<strong>owner</strong>') && html.includes('1m 12s'));
    assert.ok(!html.includes('MUST-NOT-LEAK'), 'guest alias must never render');
    assert.ok(!html.includes('HIDDEN-GUEST'), 'waiting guest alias must never render');

    assert.ok(html.includes('IN QUEUE'));
    assert.ok(html.includes('mariefred-lidar') && html.includes('waiting 3s'));
    assert.ok(html.includes('waiting 5s'));

    assert.ok(html.includes('Projects · Last 24h'));
    assert.ok(html.includes('100 reqs') && html.includes('2h 14m') && html.includes('1.2M tok'));
    assert.ok(html.includes('1 req') && html.includes('45s') && html.includes('850 tok'));
    assert.ok(html.includes('width:99%'), 'share bar reflects request share');
  });

  it('overview: handles liveActivity idle, absent fallback, empty/absent client breakdown, and escapes XSS', async () => {
    const base = {
      generatedAt: '2026-12-31T11:00:00.000Z', activeRequests: 0, lastUsedAt: null,
      last24Hours: { requests: 0, requestTimeMs: 0 },
      last24HoursByTier: {
        owner: { requests: 0, requestTimeMs: 0 },
        guest: { requests: 0, requestTimeMs: 0 },
        other: { requests: 0, requestTimeMs: 0 },
      },
      last7Days: { requests: 0, requestTimeMs: 0 },
      daily: [],
    };
    const renderWith = (summary) => renderPanel(panel('overview'), {
      m5: fakeM5({
        fetchHealth: async () => ({ ok: true }),
        fetchResidency: async () => ({ error: 'off' }),
        fetchModels: async () => ({ error: 'off' }),
        fetchOperations: async () => ({ summary }),
      }),
      descriptor: DESCRIPTOR,
    });

    const idleLive = await renderWith({ ...base, liveActivity: { active: [], waiting: [] }, last24HoursByClient: [] });
    assert.ok(idleLive.includes('Idle — no active GPU calls'));
    assert.ok(idleLive.includes('0 waiting'));
    assert.ok(idleLive.includes('No attributed owner project requests in last 24h'));

    const fallbackBusy = await renderWith({ ...base, activeRequests: 2, liveActivity: null, last24HoursByClient: null });
    assert.ok(fallbackBusy.includes('2 active model calls on GPU'));
    assert.ok(fallbackBusy.includes('0 waiting'));
    assert.ok(fallbackBusy.includes('Awaiting INFER-780'));

    const fallbackIdle = await renderWith({ ...base, activeRequests: 0, liveActivity: null, last24HoursByClient: null });
    assert.ok(fallbackIdle.includes('Idle now'));

    const xssHtml = await renderWith({
      ...base,
      liveActivity: {
        active: [{ tier: 'owner', client: '<script>x()</script>', model: '<img src=x>', route: '/r', elapsedMs: 1000 }],
        waiting: [{ tier: 'owner', client: '<b>wait</b>', model: '<svg onload=1>', route: '/r', waitMs: 2000 }],
      },
      last24HoursByClient: [{ client: '<script>c()</script>', requests: 1, totalTokens: 10, activeMs: 1000 }],
    });
    assert.ok(!xssHtml.includes('<script>x()</script>'));
    assert.ok(xssHtml.includes('&lt;script&gt;x()&lt;/script&gt;'));
    assert.ok(!xssHtml.includes('<img src=x>'));
    assert.ok(xssHtml.includes('&lt;img src=x&gt;'));
    assert.ok(!xssHtml.includes('<svg onload=1>'));
    assert.ok(xssHtml.includes('&lt;svg onload=1&gt;'));
    assert.ok(!xssHtml.includes('<script>c()</script>'));
    assert.ok(xssHtml.includes('&lt;script&gt;c()&lt;/script&gt;'));
  });

  it('overview: renders 5 retro circular gauges with fleet GPU push, INFER-772 metrics, and loaded-model pills', async () => {
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    const row = {
      hostname: 'm5',
      received_at: '2026-12-30T11:59:45.000Z',
      extra: JSON.stringify({
        gpu_mem_used_bytes: 50 * (1024 ** 3),
        gpu_mem_total_bytes: 100 * (1024 ** 3),
      }),
    };
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchResidency: async () => ({
        residency: {
          models: [
            { model: 'qwen4-35b-a3b', state: 'ready', ttl: 1800, activityState: 'serving', activeCount: 2, lastUseTs: now },
            { model: 'mellum', state: 'ready', ttl: 900, activityState: 'idle', activeCount: 0, lastUseTs: now - 60000 },
            { model: 'embedding-gemma-2', state: 'ready', ttl: null, activityState: 'idle', activeCount: 0, lastUseTs: now - 120000 },
          ],
          hostMemory: { gttUsedBytes: 10 * (1024 ** 3), gttTotalBytes: 100 * (1024 ** 3) },
          gpuAttribution: null,
          oom: null,
        },
      }),
      fetchModels: async () => ({
        models: [
          { key: 'qwen4-35b-a3b', displayName: 'Qwen4 35B', type: 'llm', loaded: true },
          { key: 'embedding-gemma-2', displayName: 'EmbeddingGemma 2', type: 'embedding', loaded: true },
        ],
      }),
      fetchOperations: async () => ({ summary: {
        generatedAt: '2026-12-30T12:00:00.000Z', activeRequests: 2,
        lastUsedAt: '2026-12-30T11:59:00.000Z',
        last24Hours: { requests: 100, requestTimeMs: 20_280_000 }, // 5h 38m
        last24HoursByTier: {
          owner: { requests: 80, requestTimeMs: 16_000_000 },
          guest: { requests: 20, requestTimeMs: 4_280_000 },
          other: { requests: 0, requestTimeMs: 0 },
        },
        last24HoursPerformance: {
          prefixCacheHitRatePct: 68,
          decodeTokPerSec: 94.5,
          okRatePct: 99,
          okCount: 99,
          errorCount: 1,
        },
        last7Days: { requests: 200, requestTimeMs: 40_000_000 },
        last7DaysGuestBreakdown: {
          byModel: [
            {
              model: 'qwen4-35b-a3b',
              requests: 20,
              promptTokens: 12000,
              completionTokens: 4500,
              totalTokens: 16500,
              medianTotalMs: 920,
              p95TotalMs: 2500,
              medianQueueWaitMs: 15,
              p95QueueWaitMs: 180,
            },
          ],
          byOutcome: [
            { outcome: 'ok', errorClass: null, requests: 19 },
            { outcome: 'error', errorClass: 'timeout', requests: 1 },
          ],
        },
        daily: [{ date: '2026-12-30', requests: 100, requestTimeMs: 20_280_000 }],
      } }),
    });
    const html = await renderPanel(panel('overview'), {
      db: {},
      m5,
      descriptor: DESCRIPTOR,
      getLatestFleetMetric: () => row,
      now,
    });
    assert.equal((html.match(/class="m5-gauge /g) || []).length, 5, 'renders exactly 5 circular retro gauges');
    assert.ok(html.includes('50.0') && html.includes('of 100.0 GiB · 50%'), 'fleet push wins over residency fallback');
    assert.ok(html.includes('5h 38m req time'));
    assert.ok(html.includes('68') && html.includes('Prefix cache'));
    assert.ok(html.includes('94.5') && html.includes('tok/s'));
    assert.ok(html.includes('m5-gauge-tick is-major'), 'gauge renders major graduated scale ticks');
    assert.ok((html.match(/class="m5-gauge-tick[ "]/g) || []).length === 5 * 25, 'each gauge renders 25 graduated ticks (0..24)');
    assert.ok(html.includes('m5-gauge-seg-gap'), 'gauge renders LED segment gaps');
    assert.ok(html.includes('m5-gauge-pointer is-ok'), 'gauge renders bright indicator pointer');
    assert.ok(html.includes('m5-gauge-scale-label'), 'gauge renders scale min/max micro-labels');
    assert.ok(html.includes('stroke-dasharray="85.87 257.61"'), '50% GPU gauge arc SVG dasharray matches half of 240deg sweep');

    const fs = require('fs');
    const path = require('path');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'inference.css'), 'utf8');
    const arcRule = css.match(/\.m5-gauge-arc\s*\{[^}]*\}/);
    assert.ok(arcRule, '.m5-gauge-arc CSS rule exists');
    assert.ok(!/stroke-dasharray\s*:\s*0\b/.test(arcRule[0]), '.m5-gauge-arc CSS must not hardcode stroke-dasharray: 0');
    assert.ok(html.includes('99') && html.includes('99 ok · 1 err'));
    assert.ok(html.includes('m5-loaded-pill is-active') && html.includes('Qwen4 35B') && html.includes('active (2)'));
    assert.ok(html.includes('m5-loaded-pill is-embed') && html.includes('EmbeddingGemma 2') && html.includes('embed'));
    assert.ok(html.includes('m5-loaded-pill is-idle') && html.includes('mellum') && html.includes('idle'));
    assert.ok(html.includes('Guest workload (7d)'));
    assert.ok(html.includes('17k') && html.includes('16500 total tokens'));
    assert.ok(html.includes('920ms / 2.5s'));
    assert.ok(html.includes('15ms / 180ms'));
    assert.ok(html.includes('error · timeout: 1'));
  });

  it('overview: falls back to residency.hostMemory and renders graceful — awaiting states', async () => {
    const m5 = fakeM5({
      fetchHealth: async () => ({ ok: true }),
      fetchResidency: async () => ({
        residency: {
          models: [],
          hostMemory: { gttUsedBytes: 25 * (1024 ** 3), gttTotalBytes: 100 * (1024 ** 3) },
          gpuAttribution: null,
          oom: null,
        },
      }),
      fetchModels: async () => ({ models: [] }),
      fetchOperations: async () => ({ summary: {
        generatedAt: '2026-12-30T12:00:00.000Z', activeRequests: 0,
        lastUsedAt: null,
        last24Hours: { requests: 0, requestTimeMs: 0 },
        last24HoursByTier: {
          owner: { requests: 0, requestTimeMs: 0 },
          guest: { requests: 0, requestTimeMs: 0 },
          other: { requests: 0, requestTimeMs: 0 },
        },
        last7Days: { requests: 0, requestTimeMs: 0 },
        daily: [],
      } }),
    });
    const html = await renderPanel(panel('overview'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('25.0') && html.includes('of 100.0 GiB · 25%'), 'uses residency.hostMemory fallback');
    assert.equal((html.match(/class="m5-gauge-sub">awaiting INFER-772</g) || []).length, 3, 'three INFER-772 gauges show graceful awaiting state');
    assert.ok(html.includes('Awaiting INFER-771'));
  });

  it('overview: lights up DECODE SPEED gauge from live decodeTokPerSecMedian/Mean fields', async () => {
    const base = {
      generatedAt: '2026-12-31T12:00:00.000Z', activeRequests: 0, lastUsedAt: null,
      last24Hours: { requests: 10, requestTimeMs: 60_000 },
      last24HoursByTier: {
        owner: { requests: 10, requestTimeMs: 60_000 },
        guest: { requests: 0, requestTimeMs: 0 },
        other: { requests: 0, requestTimeMs: 0 },
      },
      last7Days: { requests: 10, requestTimeMs: 60_000 },
      daily: [],
    };
    const renderPerf = (perf) => renderPanel(panel('overview'), {
      m5: fakeM5({
        fetchHealth: async () => ({ ok: true }),
        fetchResidency: async () => ({ error: 'off' }),
        fetchModels: async () => ({ error: 'off' }),
        fetchOperations: async () => ({ summary: { ...base, last24HoursPerformance: perf } }),
      }),
      descriptor: DESCRIPTOR,
    });
    const medianHtml = await renderPerf({ decodeTokPerSecMedian: 112.6, decodeTokPerSecMean: 88.2 });
    assert.ok(medianHtml.includes('113') && medianHtml.includes('tok/s'), 'uses decodeTokPerSecMedian');
    const meanHtml = await renderPerf({ decodeTokPerSecMean: 74.3 });
    assert.ok(meanHtml.includes('74.3') && meanHtml.includes('tok/s'), 'falls back to decodeTokPerSecMean');
  });

  it('overview: renders empty guest state and escapes XSS in guest breakdown', async () => {
    const base = {
      generatedAt: '2026-12-30T12:00:00.000Z', activeRequests: 0, lastUsedAt: null,
      last24Hours: { requests: 1, requestTimeMs: 1000 },
      last24HoursByTier: {
        owner: { requests: 0, requestTimeMs: 0 },
        guest: { requests: 1, requestTimeMs: 1000 },
        other: { requests: 0, requestTimeMs: 0 },
      },
      last7Days: { requests: 1, requestTimeMs: 1000 },
      daily: [],
    };
    const emptyHtml = await renderPanel(panel('overview'), {
      m5: fakeM5({
        fetchHealth: async () => ({ ok: true }),
        fetchResidency: async () => ({ error: 'off' }),
        fetchModels: async () => ({ error: 'off' }),
        fetchOperations: async () => ({ summary: { ...base, last7DaysGuestBreakdown: { byModel: [], byOutcome: [] } } }),
      }),
      descriptor: DESCRIPTOR,
    });
    assert.ok(emptyHtml.includes('No guest traffic in last 7 days'));

    const xssHtml = await renderPanel(panel('overview'), {
      m5: fakeM5({
        fetchHealth: async () => ({ ok: true }),
        fetchResidency: async () => ({ error: 'off' }),
        fetchModels: async () => ({ error: 'off' }),
        fetchOperations: async () => ({ summary: {
          ...base,
          last7DaysGuestBreakdown: {
            byModel: [{
              model: '<script>alert(1)</script>',
              requests: 1, promptTokens: 1, completionTokens: 1, totalTokens: 2,
              medianTotalMs: 10, p95TotalMs: 20, medianQueueWaitMs: 0, p95QueueWaitMs: 0,
            }],
            byOutcome: [{ outcome: '<b>err</b>', errorClass: '<img src=x>', requests: 1 }],
          },
        } }),
      }),
      descriptor: DESCRIPTOR,
    });
    assert.ok(!xssHtml.includes('<script>alert(1)</script>'));
    assert.ok(xssHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!xssHtml.includes('<img src=x>'));
    assert.ok(xssHtml.includes('&lt;img src=x&gt;'));
  });

  const QUEUE = {
    schema: 'm5-queue/v1', generatedAt: '2026-12-28T18:00:00.000Z', total: 5,
    items: [
      { source: 'jobs', name: 'dronelab', state: 'running', queuedAt: null, startedAt: '2026-12-28T17:30:00.000Z', endsBy: '2026-12-28T19:00:00.000Z', waitsFor: null, progress: null },
      { source: 'ask', name: null, state: 'running', queuedAt: null, startedAt: null, endsBy: null, waitsFor: null, progress: { done: 4, total: 10 } },
      { source: 'evals', name: 'live-a', state: 'waiting', queuedAt: '2026-12-27T17:00:00.000Z', startedAt: null, endsBy: null, waitsFor: 'evals_paused', progress: null },
      { source: 'evals', name: '<b>x</b>', state: 'unknown', queuedAt: null, startedAt: null, endsBy: null, waitsFor: null, progress: null, prompt: 'private' },
    ],
    modelCalls: { running: 1, waiting: 0 },
    blocks: [{ kind: 'evals_paused', name: null, since: null, until: null }, { kind: 'model_hold', name: 'qwen4', since: null, until: '2026-12-29T05:00:00.000Z' }],
    planned: [{ action: 'evals_resume', at: '2026-12-28T21:00:00.000Z' }],
    unknown: [],
  };
  const queueWith = (status, body) => fakeM5({
    fetchQueue: (base) => M5.fetchQueue(base, 'monitor-key', { _fetch: async () => ({ ok: status === 200, status, json: async () => body }) }),
  });
  const renderQueue = (status, body) => renderPanel(panel('queue'), { m5: queueWith(status, body), descriptor: DESCRIPTOR });

  it('queue: lists running and waiting jobs with Swedish times and escapes names', async () => {
    const html = await renderQueue(200, QUEUE);
    assert.ok(html.indexOf('dronelab') < html.indexOf('Waiting') && html.indexOf('Waiting') < html.indexOf('live-a'));
    assert.ok(html.includes('since 18:30 · ends by 20:00'));
    assert.ok(html.includes('4 of 10 done'));
    assert.ok(html.includes('queued Sun 27 Dec 18:00 · eval queue paused'));
    assert.ok(html.includes('Eval queue opens 22:00'));
    assert.ok(html.includes('Reserved for qwen4 until Tue 29 Dec 06:00'));
    assert.ok(html.includes('1 more not listed'));
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;') && !html.includes('<b>x'));
    assert.ok(!html.includes('private'));
  });

  it('queue: puts the owner project first and says when none was stated (INFER-805)', async () => {
    const job = { state: 'running', queuedAt: null, startedAt: null, endsBy: null, waitsFor: null, progress: null };
    const items = [
      { ...job, source: 'ask', name: null, client: 'munin-memory' },
      { ...job, source: 'image', name: 'krea', client: '<i>p</i>' },
      { ...job, source: 'ask', name: null, client: null, state: 'waiting' },
      { ...job, source: 'image', name: 'guest-model', client: null, state: 'waiting' },
    ];
    const html = await renderQueue(200, { ...QUEUE, total: 4, items });
    assert.ok(html.includes('<div class="m5-pipe-name">munin-memory</div>'));
    assert.ok(html.includes('&lt;i&gt;p&lt;/i&gt;') && html.includes('<div class="m5-pipe-facts">krea</div>'));
    assert.strictEqual(html.split('project not stated').length - 1, 1);
    // A gateway from before INFER-805 sends no client: the card looks as it did.
    const older = await renderQueue(200, { ...QUEUE, total: 1, items: [{ ...job, source: 'ask', name: null }] });
    assert.ok(older.includes('<div class="m5-pipe-name">Batch of questions</div>') && !older.includes('not stated'));
  });

  it('queue: an empty list says None, but never when a source could not be read', async () => {
    const empty = { ...QUEUE, items: [], total: 0, blocks: [], planned: [] };
    assert.ok((await renderQueue(200, empty)).includes('>None<'));
    const partial = await renderQueue(200, { ...empty, unknown: ['evals'] });
    assert.ok(partial.includes('None known') && partial.includes('the eval queue') && partial.includes('There may be more jobs'));
  });

  it('queue: renders 3-stage pipeline idle, busy modelCalls-only, FIFO waiting chips, and holds banner', async () => {
    const idle = await renderQueue(200, {
      ...QUEUE, items: [], total: 0, blocks: [], planned: [], modelCalls: { running: 0, waiting: 0 },
    });
    assert.ok(idle.includes('IDLE'));
    assert.ok(idle.includes('GPU free · ready for inference'));
    assert.ok(!idle.includes('m5-holds-banner'), 'holds banner hidden cleanly when empty');

    const busyCallsOnly = await renderQueue(200, {
      ...QUEUE, items: [], total: 0, blocks: [], planned: [], modelCalls: { running: 2, waiting: 3 },
    });
    assert.ok(busyCallsOnly.includes('2 active'));
    assert.ok(busyCallsOnly.includes('2 active model calls on GPU'));
    assert.ok(busyCallsOnly.includes('3 waiting'));
    assert.ok(busyCallsOnly.includes('3 queued model calls'));
    assert.ok(!busyCallsOnly.includes('IDLE'));

    const maint = await renderQueue(200, {
      ...QUEUE,
      blocks: [{ kind: 'maintenance', name: null, since: null, until: '2026-12-28T20:00:00.000Z' }],
      planned: [],
    });
    assert.ok(maint.includes('m5-holds-banner'));
    assert.ok(maint.includes('Closed for maintenance until 21:00'));
    assert.ok(maint.includes('m5-pipe-pos">#1'));
    assert.ok(maint.includes('1d wait'));
    assert.ok(maint.includes('m5-pipe-progress'));
  });

  it('queue: an older gateway, an error and a malformed answer are unavailable, not empty', async () => {
    assert.ok((await renderQueue(403, {})).includes('does not offer the job list yet'));
    assert.ok((await renderQueue(503, { status: 'busy' })).includes('queue HTTP 503'));
    for (const bad of [null, {}, { ...QUEUE, items: [null] }, { ...QUEUE, items: [{ source: 'x', state: 'running' }] }, { ...QUEUE, planned: [{ action: 'evals_resume', at: 'soon' }] }]) {
      assert.ok((await renderQueue(200, bad)).includes('queue response malformed'));
    }
  });

  it('models: success path renders the model list', async () => {
    const m5 = fakeM5({ fetchModels: async () => ({ models: [{ key: 'mellum', loaded: true, displayName: 'Mellum' }] }) });
    const html = await renderPanel(panel('models'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('<h3>Models</h3>'));
    assert.ok(html.includes('Mellum'));
    assert.ok(html.includes('Loaded now'));
  });

  it('models: error path renders a graceful note', async () => {
    const m5 = fakeM5({ fetchModels: async () => ({ error: 'models HTTP 403' }) });
    const html = await renderPanel(panel('models'), { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('<h3>Models</h3>'));
    assert.ok(html.includes('403'));
    assert.ok(/unavailable/i.test(html));
  });

  it('capability-map: builds the matrix from a live ledger', async () => {
    const report = [{ taskType: 'classify', modelId: 'mellum', verdict: 'viable', successRate: 0.9, avgTokPerSec: 138, attempts: 5 }];
    const m5 = fakeM5({ fetchLedger: async () => ({ report, recent: [] }) });
    const html = await renderPanel({ view: 'capability-map' }, { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('Capability Map'));
    assert.ok(html.includes('classify'));
    assert.ok(html.includes('90%'));
  });

  it('capability-map: ledger error renders the unavailable note', async () => {
    const m5 = fakeM5({ fetchLedger: async () => ({ error: 'ledger HTTP 403' }) });
    const html = await renderPanel({ view: 'capability-map' }, { m5, descriptor: DESCRIPTOR });
    assert.ok(/Ledger unavailable/.test(html));
    assert.ok(html.includes('403'));
  });

  it('findings: ledger up but generation null → static findings only', async () => {
    const m5 = fakeM5({
      fetchLedger: async () => ({ report: [{ verdict: 'viable' }, { verdict: 'not_viable' }], recent: [] }),
      generateFindings: async () => null,
    });
    const html = await renderPanel({ view: 'findings', label: 'What We Learned' }, { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('What We Learned'));
    assert.ok(html.includes('fast workhorse')); // a STATIC_FINDINGS bullet
    assert.ok(/unavailable/i.test(html)); // generated-empty footer
  });

  it('usage: parses Prometheus text into the usage card', async () => {
    const text = [
      '# HELP homeserver_requests_total requests',
      'homeserver_requests_total{model="mellum",outcome="ok"} 5',
      'homeserver_tokens_total{model="mellum",direction="prompt"} 100',
      'homeserver_tokens_total{model="mellum",direction="completion"} 50',
    ].join('\n');
    const m5 = fakeM5({ fetchMetrics: async () => ({ text }) });
    const html = await renderPanel({ view: 'usage', label: 'Usage Metrics' }, { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('Usage Metrics'));
    assert.ok(html.includes('mellum'));
  });

  it('usage: malformed body (parse errors, no samples) → malformed note', async () => {
    const m5 = fakeM5({ fetchMetrics: async () => ({ text: '<html>proxy error</html>' }) });
    const html = await renderPanel({ view: 'usage', label: 'Usage Metrics' }, { m5, descriptor: DESCRIPTOR });
    assert.ok(html.includes('metrics malformed'));
  });

  it('routing: no snapshot file → derives a hint from the live ledger', async () => {
    const report = [{ taskType: 'classify', modelId: 'mellum', verdict: 'viable', successRate: 0.9, avgTokPerSec: 138 }];
    const m5 = fakeM5({ fetchLedger: async () => ({ report, recent: [] }) });
    const html = await renderPanel({ view: 'routing' }, { m5, descriptor: DESCRIPTOR, env: {} });
    assert.ok(/Routing/.test(html));
    assert.ok(html.includes('classify'));
    assert.ok(html.includes('delegate-local'));
  });

  it('routing: reads a snapshot file when M5_ROUTING_JSON_PATH points at one', async () => {
    const snapshot = { globalRule: 'escalate SQL', modelProfiles: {}, routing: { classify: { verdict: 'delegate-local', model: 'mellum', passRate: 0.9 } } };
    const fs = { existsSync: () => true, readFileSync: () => JSON.stringify(snapshot) };
    const html = await renderPanel({ view: 'routing' }, { descriptor: DESCRIPTOR, env: { M5_ROUTING_JSON_PATH: '/x/routing.json' }, fs });
    assert.ok(html.includes('Routing Plan'));
    assert.ok(html.includes('escalate SQL'));
  });

  it('unknown view degrades to a labelled note (never throws)', async () => {
    const html = await renderPanel({ id: 'mystery', view: 'nope', label: 'Mystery' }, { descriptor: DESCRIPTOR });
    assert.ok(html.includes('Mystery'));
    assert.ok(/No inference renderer/.test(html));
  });

  it('never emits an unescaped script even if the ledger carries one', async () => {
    const report = [{ taskType: '<script>alert(1)</script>', modelId: 'mellum', verdict: 'viable', successRate: 0.5 }];
    const m5 = fakeM5({ fetchLedger: async () => ({ report, recent: [] }) });
    const html = await renderPanel({ view: 'capability-map' }, { m5, descriptor: DESCRIPTOR });
    assert.ok(!/<script>alert/.test(html), 'task type must be escaped');
    assert.ok(html.includes('&lt;script&gt;'));
  });

  it('never derives the authenticated fetch base from descriptor links (SSRF / token-leak guard)', async () => {
    // The gateway fetch carries the M5 bearer token; a network descriptor must not be able to
    // redirect it. The base must come from trusted server config, not descriptor.links.
    let calledBase = 'UNSET';
    const m5 = fakeM5({ fetchModels: async (base) => { calledBase = base; return { models: [] }; } });
    const evil = { service: { instance_id: 'm5' }, links: { ledger: 'http://attacker.example/ledger' } };
    await renderPanel(panel('models'), { m5, descriptor: evil }); // no deps.gatewayUrl → trusted env default
    assert.ok(!String(calledBase).includes('attacker.example'), 'descriptor links must not set the fetch base');
    // and an explicit trusted override IS honoured (the only allowed source)
    await renderPanel(panel('models'), { m5, descriptor: evil, gatewayUrl: 'http://trusted:8080' });
    assert.equal(calledBase, 'http://trusted:8080');
  });
});
