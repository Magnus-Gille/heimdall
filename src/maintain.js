'use strict';

const { openDatabase, pruneFleetMetrics, pruneSyntheticJourneys } = require('./db');

function run() {
  const db = openDatabase();
  const now = new Date().toISOString();
  console.log(`[${now}] Starting daily maintenance`);

  // Hour-aligned so an hourly bucket is never rolled up from a partial hour and
  // later overwritten by the remainder on the next day's run.
  const HOUR_MS = 3600 * 1000;
  const sevenDaysAgo = new Date(Math.floor((Date.now() - 7 * 24 * HOUR_MS) / HOUR_MS) * HOUR_MS).toISOString();
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 3600 * 1000).toISOString();

  // Wrap rollup + delete in a transaction for atomicity (Issue 6)
  const rollupAndClean = db.transaction(() => {
    // 1. Aggregate raw metrics older than 7 days into hourly buckets
    console.log('  Aggregating hourly rollups for data older than 7 days...');
    db.prepare(`
      INSERT OR REPLACE INTO metrics_rollup (period, bucket, host, metric, min_value, max_value, avg_value, sample_count, unit, metadata)
      SELECT
        'hourly',
        strftime('%Y-%m-%dT%H:00:00Z', timestamp),
        host,
        metric,
        MIN(value),
        MAX(value),
        AVG(value),
        COUNT(*),
        MIN(unit),
        NULL
      FROM metrics
      WHERE timestamp < ?
        AND value IS NOT NULL
      GROUP BY strftime('%Y-%m-%dT%H:00:00Z', timestamp), host, metric
    `).run(sevenDaysAgo);
    console.log('  Hourly rollups aggregated');

    // 2. Aggregate hourly metrics older than 90 days into daily buckets
    console.log('  Aggregating daily rollups for hourly data older than 90 days...');
    db.prepare(`
      INSERT OR REPLACE INTO metrics_rollup (period, bucket, host, metric, min_value, max_value, avg_value, sample_count, unit, metadata)
      SELECT
        'daily',
        strftime('%Y-%m-%d', bucket),
        host,
        metric,
        MIN(min_value),
        MAX(max_value),
        SUM(avg_value * sample_count) / SUM(sample_count),
        SUM(sample_count),
        MIN(unit),
        NULL
      FROM metrics_rollup
      WHERE period = 'hourly'
        AND bucket < ?
      GROUP BY strftime('%Y-%m-%d', bucket), host, metric
    `).run(ninetyDaysAgo);

    // 3. Delete raw data older than 7 days
    console.log('  Deleting raw metrics older than 7 days...');
    const deleteRaw = db.prepare('DELETE FROM metrics WHERE timestamp < ?').run(sevenDaysAgo);
    console.log(`  Deleted ${deleteRaw.changes} raw metric rows`);

    // 4. Delete hourly rollups older than 90 days (now covered by daily)
    console.log('  Deleting hourly rollups older than 90 days...');
    const deleteHourly = db.prepare(
      "DELETE FROM metrics_rollup WHERE period = 'hourly' AND bucket < ?"
    ).run(ninetyDaysAgo);
    console.log(`  Deleted ${deleteHourly.changes} hourly rollup rows`);

    // 5. Delete events older than 90 days (prevents unbounded growth)
    console.log('  Deleting events older than 90 days...');
    const deleteEvents = db.prepare('DELETE FROM events WHERE timestamp < ?').run(ninetyDaysAgo);
    console.log(`  Deleted ${deleteEvents.changes} old event rows`);

    // 5b. Delete old code_health_audit rows (keep 30 days)
    try {
      const deleteAudit = db.prepare('DELETE FROM code_health_audit WHERE created_at < ?').run(thirtyDaysAgo);
      console.log(`  Deleted ${deleteAudit.changes} old code_health_audit rows`);
    } catch { /* table may not exist in older schemas */ }

    // 6. Delete old service_versions (keep 30 days)
    const deleteSV = db.prepare('DELETE FROM service_versions WHERE checked_at < ?').run(thirtyDaysAgo);
    console.log(`  Deleted ${deleteSV.changes} old service version rows`);

    // 7. Prune raw fleet_metrics older than 7 days (dense 30s push data; the
    //    scalar fan-out into `metrics` is already rolled up above for history).
    const deleteFleet = pruneFleetMetrics(db, sevenDaysAgo);
    console.log(`  Deleted ${deleteFleet} raw fleet_metrics rows`);

    // 8. Synthetic outcomes can contain diagnostic trace identifiers. Match
    //    the parent platform's six-month operational-telemetry retention.
    const deleteJourneys = pruneSyntheticJourneys(db, sixMonthsAgo);
    console.log(`  Deleted ${deleteJourneys} expired synthetic journey rows`);
  });

  rollupAndClean();

  // VACUUM + WAL checkpoint outside the transaction (cannot run inside one)
  console.log('  Running VACUUM...');
  db.exec('VACUUM');
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch { /* ignore if not in WAL mode */ }

  db.close();
  console.log(`[${new Date().toISOString()}] Maintenance complete`);
}

run();
