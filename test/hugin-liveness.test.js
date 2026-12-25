'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  computeWorkerLivenessThresholdMs,
  parsePollIntervalMs,
  assessWorkerLiveness,
} = require('../src/hugin-liveness');

const NOW = Date.parse('2026-12-25T22:00:00.000Z');
const isoAt = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const hb = (obj) => ({ raw: JSON.stringify(obj), updated_at: obj.polled_at || isoAt(0) });

describe('hugin-liveness contract (HEIM-78)', () => {
  it('computes threshold as max(3 * pollIntervalMs, 180s) and validates bounds', () => {
    assert.equal(computeWorkerLivenessThresholdMs(30_000), 180_000);
    assert.equal(computeWorkerLivenessThresholdMs(60_000), 180_000);
    assert.equal(computeWorkerLivenessThresholdMs(120_000), 360_000);
    assert.throws(() => computeWorkerLivenessThresholdMs(0), RangeError);
    assert.throws(() => computeWorkerLivenessThresholdMs(3_600_001), RangeError);
    assert.equal(parsePollIntervalMs('invalid'), 30_000);
    assert.equal(parsePollIntervalMs('9999999'), 3_600_000);
  });

  it('healthy-idle and healthy-busy never raise attention', () => {
    const idle = assessWorkerLiveness({
      heartbeat: hb({ worker_id: 'hugin-huginmunin', polled_at: isoAt(-180_000), current_task: null }),
      now: NOW,
      pendingCount: 5,
    });
    assert.equal(idle.state, 'healthy-idle');
    assert.equal(idle.attention, false);

    const busy = assessWorkerLiveness({
      heartbeat: hb({ worker_id: 'hugin-huginmunin', polled_at: isoAt(-60_000), current_task: 'tasks/20261225-long-job' }),
      now: NOW,
      pendingCount: 3,
    });
    assert.equal(busy.state, 'healthy-busy');
    assert.equal(busy.attention, false);
    assert.equal(busy.currentTask, 'tasks/20261225-long-job');
  });

  it('stale raises attention when queued or queue unknown, not when empty', () => {
    const raw = hb({ worker_id: 'hugin-huginmunin', polled_at: isoAt(-180_001), current_task: null });

    const queued = assessWorkerLiveness({ heartbeat: raw, now: NOW, pendingCount: 2 });
    assert.equal(queued.state, 'stale');
    assert.equal(queued.attention, true);

    const unknown = assessWorkerLiveness({ heartbeat: raw, now: NOW, pendingCount: null });
    assert.equal(unknown.state, 'stale');
    assert.equal(unknown.attention, true);

    const empty = assessWorkerLiveness({ heartbeat: raw, now: NOW, pendingCount: 0 });
    assert.equal(empty.state, 'stale');
    assert.equal(empty.attention, false);
  });

  it('absent raises attention when queued or unknown, not when empty', () => {
    assert.equal(assessWorkerLiveness({ heartbeat: null, now: NOW, pendingCount: 1 }).state, 'absent');
    assert.equal(assessWorkerLiveness({ heartbeat: null, now: NOW, pendingCount: 1 }).attention, true);
    assert.equal(assessWorkerLiveness({ heartbeat: null, now: NOW, pendingCount: null }).attention, true);
    assert.equal(assessWorkerLiveness({ heartbeat: null, now: NOW, pendingCount: 0 }).attention, false);
  });

  it('flags malformed JSON, bad worker_id, bad current_task, and excessive future skew', () => {
    assert.equal(assessWorkerLiveness({ heartbeat: { raw: '{bad' }, now: NOW, pendingCount: 1 }).state, 'malformed');
    assert.equal(assessWorkerLiveness({ heartbeat: { raw: '{bad' }, now: NOW, pendingCount: 1 }).attention, true);
    assert.equal(assessWorkerLiveness({ heartbeat: { raw: '{bad' }, now: NOW, pendingCount: 0 }).attention, false);

    const badWorker = hb({ worker_id: 'bad id!', polled_at: isoAt(0), current_task: null });
    assert.equal(assessWorkerLiveness({ heartbeat: badWorker, now: NOW, pendingCount: 1 }).state, 'malformed');

    const badTask = hb({ worker_id: 'w1', polled_at: isoAt(0), current_task: 'projects/secret' });
    assert.equal(assessWorkerLiveness({ heartbeat: badTask, now: NOW, pendingCount: 1 }).state, 'malformed');

    // Within 60s skew tolerance: healthy
    const okSkew = hb({ worker_id: 'w1', polled_at: isoAt(30_000), current_task: null });
    assert.equal(assessWorkerLiveness({ heartbeat: okSkew, now: NOW, pendingCount: 1 }).state, 'healthy-idle');

    // Beyond 60s skew tolerance: malformed
    const badSkew = hb({ worker_id: 'w1', polled_at: isoAt(61_000), current_task: null });
    assert.equal(assessWorkerLiveness({ heartbeat: badSkew, now: NOW, pendingCount: 1 }).state, 'malformed');
  });

  it('returns unknown (no attention transition) on DB read errors and normalizes SQLite UTC updated_at', () => {
    const errRes = assessWorkerLiveness({ heartbeat: { readError: true }, now: NOW, pendingCount: 5 });
    assert.equal(errRes.state, 'unknown');
    assert.equal(errRes.attention, false);

    const sqliteFallback = assessWorkerLiveness({
      heartbeat: { raw: JSON.stringify({ worker_id: 'w1', current_task: null }), updated_at: '2026-12-25 21:59:00' },
      now: NOW,
      pendingCount: 2,
    });
    assert.equal(sqliteFallback.state, 'healthy-idle');
    assert.equal(sqliteFallback.ageMs, 60_000);
  });
});
