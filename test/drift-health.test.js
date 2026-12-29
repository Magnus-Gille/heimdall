'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { classifyHealthPayload, collectServiceDrift } = require('../src/drift');

test('classifyHealthPayload accepts the live /health contract and fails closed otherwise', () => {
  assert.deepEqual(
    classifyHealthPayload({ status: 'ok', service: 'hugin', version: '1.2.3' }),
    { status: 'healthy', reason: null },
  );

  for (const status of ['fail', 'warn', 'degraded']) {
    const result = classifyHealthPayload({ status, service: 'hugin' });
    assert.equal(result.status, 'unhealthy', status);
    assert.equal(result.reason, `health status=${status}`);
  }

  assert.deepEqual(
    classifyHealthPayload({ status: 'future-status', service: 'hugin' }),
    { status: 'unknown', reason: 'unknown health status=future-status' },
  );
  assert.deepEqual(
    classifyHealthPayload({ status: null, service: 'hugin' }),
    { status: 'malformed', reason: 'health status was missing or malformed' },
  );
  assert.deepEqual(
    classifyHealthPayload({ service: 'hugin' }),
    { status: 'malformed', reason: 'health status was missing or malformed' },
  );
});

test('collectServiceDrift persists non-OK HTTP health as unhealthy', async () => {
  const db = openDatabase(':memory:');
  try {
    const results = await collectServiceDrift(db, {
      services: [{ name: 'probe-fixture', host: 'control-node', health_url: 'http://probe-fixture/health' }],
      fetch: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ status: 'ok', version: 'stamped-commit' }),
      }),
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].health_status, 'unhealthy');
    assert.equal(results[0].health_reason, 'HTTP 503');
    const row = db.prepare(`
      SELECT deployed_commit, health_status, health_reason
      FROM service_versions WHERE service = ?
    `).get('probe-fixture');
    assert.equal(row.deployed_commit, 'stamped-commit');
    assert.equal(row.health_status, 'unhealthy');
    assert.equal(row.health_reason, 'HTTP 503');
  } finally {
    db.close();
  }
});

test('collectServiceDrift classifies remote HTTP 503 as unhealthy despite status-ok JSON', async () => {
  const db = openDatabase(':memory:');
  let command;
  try {
    const results = await collectServiceDrift(db, {
      services: [{
        name: 'remote-probe-fixture',
        host: 'nas',
        ssh_host: '192.0.2.20',
        health_url: 'http://192.0.2.20:3031/health',
      }],
      execSync: (remoteCommand) => {
        command = remoteCommand;
        return '{"status":"ok","version":"remote-commit"}\n503';
      },
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].deployed_commit, 'remote-commit');
    assert.equal(results[0].health_status, 'unhealthy');
    assert.equal(results[0].health_reason, 'HTTP 503');
    const row = db.prepare(`
      SELECT deployed_commit, health_status, health_reason
      FROM service_versions WHERE service = ?
    `).get('remote-probe-fixture');
    assert.deepEqual(row, {
      deployed_commit: 'remote-commit',
      health_status: 'unhealthy',
      health_reason: 'HTTP 503',
    });
    assert.match(command, /curl -s -m 5 -w '\\n%\{http_code\}' -- http:\/\/192\.0\.2\.20:3031\/health/u);
  } finally {
    db.close();
  }
});

test('collectServiceDrift preserves remote HTTP 200 status-ok success', async () => {
  const db = openDatabase(':memory:');
  try {
    const results = await collectServiceDrift(db, {
      services: [{
        name: 'remote-probe-fixture',
        host: 'nas',
        ssh_host: '192.0.2.20',
        health_url: 'http://192.0.2.20:3031/health',
      }],
      execSync: () => '{"status":"ok","version":"remote-commit"}\n200',
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].deployed_commit, 'remote-commit');
    assert.equal(results[0].health_status, 'healthy');
    assert.equal(results[0].health_reason, null);
  } finally {
    db.close();
  }
});

test('collectServiceDrift preserves malformed status when /health returns JSON null', async () => {
  const db = openDatabase(':memory:');
  try {
    const results = await collectServiceDrift(db, {
      services: [{ name: 'null-json-fixture', host: 'control-node', health_url: 'http://null-json-fixture/health' }],
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => null,
      }),
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].health_status, 'malformed');
    assert.equal(results[0].health_reason, 'health response was not an object');
    assert.equal(results[0].deployed_commit, 'ok');
  } finally {
    db.close();
  }
});

test('collectServiceDrift clears abort timers in finally when fetch or json() throws', async () => {
  const db = openDatabase(':memory:');
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const cleared = [];
  let nextId = 1000;
  global.setTimeout = () => nextId++;
  global.clearTimeout = (id) => { cleared.push(id); };
  try {
    await collectServiceDrift(db, {
      services: [
        { name: 'static-throw', host: 'control-node', type: 'static', health_url: 'http://static-throw/' },
        { name: 'json-fetch-throw', host: 'control-node', health_url: 'http://json-fetch-throw/health' },
        { name: 'json-parse-throw', host: 'control-node', health_url: 'http://json-parse-throw/health' },
      ],
      fetch: async (url) => {
        if (url.includes('json-parse-throw')) {
          return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } };
        }
        throw new Error('network boom');
      },
    });
    assert.deepEqual(cleared, [1000, 1001, 1002]);
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    db.close();
  }
});
