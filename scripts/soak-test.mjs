#!/usr/bin/env node
// Soak run: `pnpm -s soak`. Holds a moderate, steady request rate against a
// real server for a long time and samples it every window: latency, errors,
// RSS, heap after a forced GC, active handles, database and WAL size, and
// event-loop delay. It fails on growth that looks like a leak or on latency
// that rises over the run. Writes docs/operations/load-soak-fault/soak.json and
// re-renders the report.
//
// Tuning (environment): SOAK_DURATION_SECONDS (default 600), SOAK_WINDOW_SECONDS
// (default 60), SOAK_RATE (requests per second, default 100), SOAK_CONCURRENCY
// (default 8), SOAK_SEED (default 1).

import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AuditedClient, LoadRecorder, ServerProcess, bootstrapTenant, buildRequestMix, check, databaseFileSizes, environmentInfo,
  freePort, logLeaks, positiveIntegerEnv, publishResult, removeDirectory, round, runSecrets, seedFixtures,
  seededRandom, settleQueue, sleep, startModelTripwire, weightedPicker, workDirectory,
} from './load-harness.mjs';

const DURATION_MS = positiveIntegerEnv('SOAK_DURATION_SECONDS', 600) * 1_000;
const WINDOW_MS = positiveIntegerEnv('SOAK_WINDOW_SECONDS', 60) * 1_000;
const RATE_PER_SECOND = positiveIntegerEnv('SOAK_RATE', 100);
const CONCURRENCY = positiveIntegerEnv('SOAK_CONCURRENCY', 8);
const SEED = positiveIntegerEnv('SOAK_SEED', 1);
const UNTHROTTLED_RATE_LIMIT = 10_000_000;
const MEGABYTE = 1024 * 1024;
/**
 * Writes in the soak mix: about 5% of requests add a case and 2% a durable
 * job, which at the default rate is two jobs a second, within what one
 * organization's two concurrent job slots drain.
 */
const WRITE_WEIGHTS = { cases: 5, datasets: 0, jobs: 2 };
/**
 * Cases per dataset before the mix moves to a new one. A soak looks for leaks
 * and drift at a steady data shape. The dataset lists return one page, but a
 * dataset's size still sets what its count and writes touch, so rotating keeps
 * that constant and growth in a measure points at the server, not the data.
 */
const CASES_PER_DATASET = 200;

/**
 * Leak and drift thresholds, relative to the first window after warm-up (the
 * baseline), with headroom for GC and allocator noise; see THRESHOLD_RATIONALE.
 * In the full runs on the capture machine heap after GC moved by about 1% and
 * RSS by under 10% over 10 minutes.
 */
const THRESHOLDS = {
  heapGrowthRatio: 0.2,
  heapGrowthFloorMb: 8,
  rssGrowthRatio: 0.25,
  rssGrowthFloorMb: 32,
  extraHandles: 10,
  maxWalMb: 64,
  p95GrowthRatio: 1.5,
  p95GrowthFloorMs: 5,
  eventLoopDelayP99Ms: 100,
  queueWaitP95Ms: 2_000,
  errorRate: 0.01,
};

const THRESHOLD_RATIONALE = [
  `The first window is warm-up (JIT, caches, connection pool) and is excluded; the second is the baseline. Heap after a forced GC may grow by at most ${THRESHOLDS.heapGrowthRatio * 100}% of the baseline (and ${THRESHOLDS.heapGrowthFloorMb} MB, whichever is larger),`,
  `RSS by ${THRESHOLDS.rssGrowthRatio * 100}% (or ${THRESHOLDS.rssGrowthFloorMb} MB), and active handles by ${THRESHOLDS.extraHandles}; growth beyond that over a steady load is treated as a leak.`,
  `Latency must not rise: the last window's p95 may be at most ${THRESHOLDS.p95GrowthRatio}× the baseline p95 (or baseline + ${THRESHOLDS.p95GrowthFloorMs} ms, which absorbs sub-millisecond noise).`,
  `The WAL must stay under ${THRESHOLDS.maxWalMb} MB (SQLite checkpoints it every ~4 MB of writes), event-loop delay p99 under ${THRESHOLDS.eventLoopDelayP99Ms} ms in every window,`,
  `and durable-job queue wait p95 under ${THRESHOLDS.queueWaitP95Ms / 1_000} s, the queue-wait objective of the reliability baseline, since this run admits jobs within capacity. The database file grows with the cases written and is reported, not bounded.`,
].join(' ');

const megabytes = (bytes) => round(bytes / MEGABYTE, 1);
const totalHandles = (sample) => Object.values(sample.handles).reduce((sum, count) => sum + count, 0);

/** Issues requests at a steady rate: each worker waits for its next slot, and never bursts to catch up. */
async function steadyLoad({ durationMs, rate, concurrency, task }) {
  const slotMs = (concurrency * 1_000) / rate;
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    let next = started + (worker * slotMs) / concurrency;
    while (next < started + durationMs) {
      const wait = next - performance.now();
      if (wait > 0) await sleep(wait);
      await task();
      next = Math.max(next + slotMs, performance.now());
    }
  }));
}

async function main() {
  const directory = workDirectory('soak');
  const databasePath = join(directory, 'promptsheon.db');
  const tripwire = await startModelTripwire();
  const secrets = runSecrets();
  const server = await ServerProcess.start({
    workDirectory: directory, databasePath, casPath: join(directory, 'cas'), secrets, tripwireUrl: tripwire.url,
    port: await freePort(), rateLimitMax: UNTHROTTLED_RATE_LIMIT, probeIntervalMs: 1_000,
  });
  try {
    const tenant = await bootstrapTenant(server.baseUrl, Object.values(secrets));
    const literalSecrets = [...Object.values(secrets), tenant.apiKey];
    const client = new AuditedClient(server.baseUrl, { apiKey: tenant.apiKey, secrets: literalSecrets });
    const fixtures = await seedFixtures(client);
    const admitted = [];
    const pick = weightedPicker(buildRequestMix(client, fixtures, admitted, WRITE_WEIGHTS, { casesPerDataset: CASES_PER_DATASET }), seededRandom(SEED));

    const windows = [];
    const all = new LoadRecorder();
    const windowCount = Math.max(2, Math.round(DURATION_MS / WINDOW_MS));
    for (let index = 1; index <= windowCount; index += 1) {
      const recorder = new LoadRecorder();
      const windowStarted = Date.now();
      await steadyLoad({
        durationMs: WINDOW_MS,
        rate: RATE_PER_SECOND,
        concurrency: CONCURRENCY,
        task: async () => {
          const operation = pick();
          const response = await operation.run();
          recorder.record(operation.name, operation.kind, response);
          all.record(operation.name, operation.kind, response);
        },
      });
      const summary = recorder.summary();
      const sample = await server.sampleAfterGc();
      const windowSamples = server.probeSamples().filter((entry) => entry.t >= windowStarted);
      const sizes = databaseFileSizes(databasePath);
      const window = {
        index,
        requests: summary.requests,
        throughputPerSecond: summary.throughputPerSecond,
        latencyMs: summary.latencyMs,
        serverErrors: summary.serverErrors,
        networkErrors: summary.networkErrors,
        nonSuccess: round(summary.errorRate * summary.requests, 0),
        rssMb: megabytes(sample.rss),
        heapUsedMb: megabytes(sample.heapUsed),
        handles: totalHandles(sample),
        handleTypes: sample.handles,
        dbMb: megabytes(sizes.db),
        walMb: megabytes(sizes.wal),
        eventLoopDelayP99Ms: round(Math.max(0, ...windowSamples.map((entry) => entry.eventLoopDelayMs.p99))),
        eventLoopUtilization: round(windowSamples.reduce((sum, entry) => sum + entry.eventLoopUtilization, 0) / Math.max(1, windowSamples.length), 3),
      };
      windows.push(window);
      console.log(`window ${index}/${windowCount}: ${window.requests} req, p95 ${window.latencyMs.p95} ms, heap ${window.heapUsedMb} MB, rss ${window.rssMb} MB, handles ${window.handles}, wal ${window.walMb} MB`);
    }

    const queue = await settleQueue(databasePath, admitted);
    const stopped = await server.stop('SIGTERM');
    const total = all.summary();
    const baseline = windows[1];
    const last = windows[windows.length - 1];
    const heapLimit = baseline.heapUsedMb + Math.max(baseline.heapUsedMb * THRESHOLDS.heapGrowthRatio, THRESHOLDS.heapGrowthFloorMb);
    const rssLimit = baseline.rssMb + Math.max(baseline.rssMb * THRESHOLDS.rssGrowthRatio, THRESHOLDS.rssGrowthFloorMb);
    const handleLimit = baseline.handles + THRESHOLDS.extraHandles;
    const p95Limit = round(Math.max(baseline.latencyMs.p95 * THRESHOLDS.p95GrowthRatio, baseline.latencyMs.p95 + THRESHOLDS.p95GrowthFloorMs));
    const maxWal = Math.max(...windows.map((window) => window.walMb));
    const worstDelay = Math.max(...windows.map((window) => window.eventLoopDelayP99Ms));
    const violations = [...tenant.violations, ...client.violations];
    const leakedInLogs = logLeaks(server.log(), literalSecrets);
    const modelCalls = tripwire.hits();
    const checks = [
      check('Heap after GC does not grow (leak)', last.heapUsedMb <= heapLimit, `${baseline.heapUsedMb} → ${last.heapUsedMb} MB`, `<= ${round(heapLimit, 1)} MB`),
      check('RSS does not grow (leak)', last.rssMb <= rssLimit, `${baseline.rssMb} → ${last.rssMb} MB`, `<= ${round(rssLimit, 1)} MB`),
      check('Active handles do not grow (leak)', last.handles <= handleLimit, `${baseline.handles} → ${last.handles}`, `<= ${handleLimit}`),
      check('Latency does not rise', last.latencyMs.p95 <= p95Limit, `p95 ${baseline.latencyMs.p95} → ${last.latencyMs.p95} ms`, `<= ${p95Limit} ms`),
      check('WAL stays bounded', maxWal <= THRESHOLDS.maxWalMb, `${maxWal} MB at most`, `<= ${THRESHOLDS.maxWalMb} MB`),
      check('Event-loop delay p99 in every window', worstDelay <= THRESHOLDS.eventLoopDelayP99Ms, `${worstDelay} ms at worst`, `<= ${THRESHOLDS.eventLoopDelayP99Ms} ms`),
      check('5xx responses', total.serverErrors === 0, total.serverErrors, '0'),
      check('Network errors', total.networkErrors === 0, total.networkErrors, '0'),
      check('Non-2xx rate', total.errorRate < THRESHOLDS.errorRate, total.errorRate, `< ${THRESHOLDS.errorRate}`),
      check('Sustained the target rate', total.throughputPerSecond >= RATE_PER_SECOND * 0.95, `${total.throughputPerSecond} req/s`, `>= ${RATE_PER_SECOND * 0.95} req/s`),
      check('Durable-job queue wait p95 within capacity', queue.queueWaitMs.p95 < THRESHOLDS.queueWaitP95Ms, `${queue.queueWaitMs.p95} ms over ${queue.admitted} jobs`, `< ${THRESHOLDS.queueWaitP95Ms} ms`),
      check('Every admitted job settled, each once', queue.settled === queue.admitted && queue.pending === 0 && queue.multipleAttempts === 0 && queue.duplicateKeys === 0, `${queue.settled}/${queue.admitted} settled, ${queue.multipleAttempts} re-run`, 'all settled, 0 re-run'),
      check('Graceful stop after the soak (SIGTERM)', stopped.graceful, `exit ${stopped.code ?? stopped.signal} in ${stopped.elapsedMs} ms`, 'shutdown completes, exit 0'),
      check('No leak or non-envelope error in any response', violations.length === 0, violations.length === 0 ? `0 of ${client.audited} responses` : violations.slice(0, 5), '0'),
      check('No run secret in server logs', leakedInLogs === 0, leakedInLogs, '0'),
      check('No model call', modelCalls === 0, modelCalls, '0'),
    ];
    const passed = publishResult('soak', {
      environment: environmentInfo(),
      command: 'pnpm -s soak',
      description: `${DURATION_MS / 60_000} minutes at a steady ${RATE_PER_SECOND} requests per second from ${CONCURRENCY} clients, on the load run's request mix (seed ${SEED}) with fewer writes, sampled every ${WINDOW_MS / 1_000} s. Cases go to one dataset until it holds ${CASES_PER_DATASET}, then to a new one, so the data each request reads stays the same size and growth means a leak or drift in the server rather than a larger dataset. ${total.requests} requests in total; ${queue.admitted} durable jobs admitted. Heap is read after a forced GC at the end of each window.`,
      totals: total,
      queue,
      windows,
      thresholdRationale: THRESHOLD_RATIONALE,
      checks,
    });
    process.exitCode = passed ? 0 : 1;
  } finally {
    await ServerProcess.killAll();
    await tripwire.close();
    removeDirectory(directory);
  }
}

await main();
