'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openDatabase, recordFleetPush, getActiveAlerts } = require('../src/db');
const { evaluateServiceAlerts, findServiceIssues } = require('../src/fleet/service-alerts');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-svc-alerts-'));
  return openDatabase(path.join(dir, 'test.db'));
}

describe('service-alerts', () => {
  it('findServiceIssues treats missing arrays as null (not reported)', () => {
    assert.deepEqual(findServiceIssues(null), { problemServices: null, unproxiedServers: null });
    assert.deepEqual(findServiceIssues({ oom_kill_count: 0 }), { problemServices: null, unproxiedServers: null });
  });

  it('raises and auto-resolves restart-loop/failed and unproxied model-server alerts', () => {
    const db = tmpDb();
    try {
      recordFleetPush(db, {
        hostname: 'm5',
        services: [
          { unit: 'healthy.service', scope: 'system', state: 'active', sub_state: 'running', restarts: 0 },
          { unit: 'loop.service', scope: 'user', state: 'active', sub_state: 'auto-restart', restarts: 5 },
          { unit: 'bad.service', scope: 'system', state: 'failed', sub_state: 'failed', restarts: 1 },
        ],
        unproxied_model_servers: [
          { comm: 'llama-server', memory_bytes: 1024 * 1024 * 1024, unit: 'session-3.scope' },
        ],
      }, '2026-12-29T12:00:00.000Z');

      const r1 = evaluateServiceAlerts(db);
      assert.equal(r1.fired.length, 2);
      const active = getActiveAlerts(db);
      assert.equal(active.length, 2);
      assert.ok(active.some((a) => a.dedup_key === 'fleet:service-loop:m5' && a.detail.includes('loop.service') && a.detail.includes('bad.service')));
      assert.ok(active.some((a) => a.dedup_key === 'fleet:unproxied-model:m5' && a.detail.includes('llama-server')));

      // Legacy push omitting fields must NOT resolve existing alerts.
      recordFleetPush(db, { hostname: 'm5', cpu_pct: 10 }, '2026-12-29T12:01:00.000Z');
      const r2 = evaluateServiceAlerts(db);
      assert.equal(r2.fired.length, 0);
      assert.equal(r2.resolved.length, 0);
      assert.equal(getActiveAlerts(db).length, 2);

      // Clean push with explicit empty unproxied list and healthy services resolves both.
      recordFleetPush(db, {
        hostname: 'm5',
        services: [
          { unit: 'healthy.service', scope: 'system', state: 'active', sub_state: 'running', restarts: 0 },
        ],
        unproxied_model_servers: [],
      }, '2026-12-29T12:02:00.000Z');
      const r3 = evaluateServiceAlerts(db);
      assert.equal(r3.fired.length, 0);
      assert.equal(r3.resolved.length, 2);
      assert.equal(getActiveAlerts(db).length, 0);
    } finally {
      db.close();
    }
  });
});
