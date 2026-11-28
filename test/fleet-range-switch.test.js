'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const client = fs.readFileSync(path.join(__dirname, '../public/charts-client.js'), 'utf8');

function harness() {
  const hosts = ['huginmunin', 'm5'];
  const urls = [];
  const charts = [];
  class FakeChart {
    constructor(_c, config) { this.data = config.data; charts.push(this); }
    update() {}
    resize() {}
    destroy() {}
  }
  const mk = (id) => ({ hidden: true, hidden0: id, textContent: '', dataset: { hosts: JSON.stringify(hosts) }, getContext: () => ({}) });
  const elements = {};
  for (const id of ['fleet-temp-chart', 'fleet-temp-chart-wrap', 'fleet-temp-chart-status',
    'fleet-cpu-chart', 'fleet-cpu-chart-wrap', 'fleet-cpu-chart-status']) elements[id] = mk(id);
  const listeners = {};
  const classes = new Set();
  const button = (range) => ({
    dataset: { range },
    classList: { toggle() {}, remove() {}, add() {} },
    setAttribute() {},
  });
  const buttons = ['24h', '7d', '30d'].map(button);
  const document = {
    readyState: 'complete',
    documentElement: { getAttribute: () => null },
    getElementById: (id) => elements[id] || null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.fleet-range' ? buttons : []),
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  };
  const context = vm.createContext({
    document,
    Chart: FakeChart,
    localStorage: { getItem: () => null },
    fetch: async (url) => { urls.push(url); return { ok: true, json: async () => [{ x: '2026-11-01T00:00:00Z', y: 1 }] }; },
    console: { error() {} },
    setTimeout: () => {},
  });
  vm.runInContext(client, context);
  const click = (range) => {
    const btn = buttons.find((b) => b.dataset.range === range);
    for (const fn of listeners.click || []) fn({ target: { classList: { contains: () => false }, closest: () => btn } });
  };
  return { urls, charts, click, classes };
}

describe('Fleet history range switch', () => {
  it('loads CPU and temperature for every host and reloads both on a range click', async () => {
    const { urls, charts, click } = harness();
    await new Promise((r) => setImmediate(r));
    assert.equal(charts.length, 2);
    assert.ok(urls.includes('/api/metrics/m5/cpu_pct?range=24h'));
    assert.ok(urls.includes('/api/metrics/m5/temp_cpu_c?range=24h'));
    urls.length = 0;
    click('30d');
    await new Promise((r) => setImmediate(r));
    assert.equal(urls.length, 4);
    assert.ok(urls.every((u) => u.endsWith('range=30d')));
    urls.length = 0;
    click('7d');
    await new Promise((r) => setImmediate(r));
    assert.ok(urls.every((u) => u.endsWith('range=7d')));
  });
});
