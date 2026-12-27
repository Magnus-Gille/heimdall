'use strict';

// HEIM-114: the Munin sync keeps only the current `active` state entry and never
// appends per-alert fired/resolved logs.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-munin-sync-'));
const realHome = process.env.HOME;
process.env.HOME = home; // sync state file lives under os.homedir()
process.env.MUNIN_API_KEY = 'test-key-not-real';
fs.mkdirSync(path.join(home, '.heimdall'), { recursive: true });

const { openDatabase } = require('../src/db');
const { createAlert, resolveAlert } = require('../src/alerts');
const { syncAlertsToMunin } = require('../src/munin-sync');

describe('syncAlertsToMunin', () => {
  let db;
  let calls;
  const realFetch = globalThis.fetch;
  const realLog = console.log;

  beforeEach(() => {
    fs.rmSync(path.join(home, '.heimdall', 'munin-sync-state.json'), { force: true });
    db = openDatabase(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-')), 'test.db'));
    calls = [];
    console.log = () => {};
    globalThis.fetch = async (_url, init) => {
      const { params } = JSON.parse(init.body);
      calls.push({ name: params.name, args: params.arguments });
      return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) };
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    db.close();
  });

  it('writes the active state when an alert fires and when it resolves, never a log', async () => {
    createAlert(db, 'pi', 'disk', 'warning', 'Disk high', '91%');
    await syncAlertsToMunin(db);
    assert.deepEqual(calls.map((c) => c.name), ['memory_write']);
    assert.equal(calls[0].args.namespace, 'infrastructure/alerts');
    assert.equal(calls[0].args.key, 'active');
    assert.match(calls[0].args.content, /Disk high/);

    calls.length = 0;
    resolveAlert(db, 'pi', 'Disk high');
    await syncAlertsToMunin(db);
    assert.deepEqual(calls.map((c) => c.name), ['memory_write']);
    assert.match(calls[0].args.content, /No active infrastructure alerts/);
  });

  it('retries the write next cycle when Munin fails', async () => {
    createAlert(db, 'pi', 'disk', 'warning', 'Disk high', '91%');
    globalThis.fetch = async (_url, init) => {
      calls.push({ name: JSON.parse(init.body).params.name });
      return { ok: false, status: 500, text: async () => 'down' };
    };
    const warn = console.warn;
    console.warn = () => {};
    await syncAlertsToMunin(db);
    await syncAlertsToMunin(db);
    console.warn = warn;
    assert.deepEqual(calls.map((c) => c.name), ['memory_write', 'memory_write']);
  });

  it('writes nothing when the alert state is unchanged', async () => {
    createAlert(db, 'pi', 'disk', 'warning', 'Disk high', '91%');
    await syncAlertsToMunin(db);
    calls.length = 0;
    await syncAlertsToMunin(db);
    assert.equal(calls.length, 0);
  });
});

process.on('exit', () => { process.env.HOME = realHome; fs.rmSync(home, { recursive: true, force: true }); });
