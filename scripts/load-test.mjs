#!/usr/bin/env node
// Load run: `pnpm -s load`. Drives concurrent HTTP load across representative
// read and write endpoints of a real server, including durable-job admission,
// then probes the rate limiter on a restart with the default limit. Writes
// docs/operations/load-soak-fault/load.json and re-renders the report.
//
// Tuning (environment): LOAD_CONCURRENCY (default 32), LOAD_DURATION_SECONDS
// (default 60), LOAD_SEED (default 1).

import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AuditedClient, LoadRecorder, buildRequestMix, settleQueue, ServerProcess, bootstrapTenant, check, environmentInfo, freePort,
  latencySummary, logLeaks, positiveIntegerEnv, publishResult, removeDirectory, round, runPool, runSecrets,
  seedFixtures, seededRandom, startModelTripwire, weightedPicker, workDirectory,
} from './load-harness.mjs';

const CONCURRENCY = positiveIntegerEnv('LOAD_CONCURRENCY', 32);
const DURATION_MS = positiveIntegerEnv('LOAD_DURATION_SECONDS', 60) * 1_000;
const SEED = positiveIntegerEnv('LOAD_SEED', 1);
const WARMUP_REQUESTS = 300;
/** The per-caller budget the rate-limit probe runs against: the server default. */
const DEFAULT_RATE_LIMIT_PER_MINUTE = 100;
const RATE_LIMIT_PROBE_REQUESTS = 250;
const QUEUE_SETTLE_TIMEOUT_MS = 120_000;
/** A limit high enough that the throughput phase measures the server, not the limiter. */
const UNTHROTTLED_RATE_LIMIT = 10_000_000;

/**
 * Thresholds. The latency and error objectives are the initial reliability
 * objectives of docs/baseline/reliability.md; the throughput floor is about
 * half the throughput of the first full run on the capture machine after the
 * dataset lists were paged (2,175 req/s at concurrency 32 over 60 s), so only
 * a large regression fails it, such as lists that again return every row
 * (677 req/s before they were paged).
 */
const THRESHOLDS = {
  readP95Ms: 250,
  writeP95Ms: 750,
  admissionP95Ms: 500,
  errorRate: 0.01,
  minThroughputPerSecond: 1_000,
};

const THRESHOLD_RATIONALE = [
  `Latency and error objectives are the initial reliability objectives in [the reliability baseline](../baseline/reliability.md): read p95 < ${THRESHOLDS.readP95Ms} ms,`,
  `mutation p95 < ${THRESHOLDS.writeP95Ms} ms, execution admission p95 < ${THRESHOLDS.admissionP95Ms} ms and a non-LLM error rate < ${THRESHOLDS.errorRate * 100}%.`,
  'This run admits durable jobs faster than one organization may run them (two at a time), so it measures the queue at saturation: queue wait and drain rate are reported as capacity, and the queue-wait objective (p95 < 2 s under designed load) is checked by the soak run, whose job rate is within capacity.',
  `The throughput floor (${THRESHOLDS.minThroughputPerSecond} req/s) is about half the first full 60 s run on the capture machine after the dataset lists were paged (2,175 req/s), so it catches a large regression without failing on machine noise.`,
  'The mix keeps adding cases to one dataset and datasets to one capability; both list routes return one page (at most 100 rows), so throughput no longer falls as the data grows. Before they were paged the same mix reached only 677 req/s, which this floor fails.',
  'Correctness checks have no headroom: zero 5xx, zero network errors, every admitted job settled exactly once, zero model calls, zero leaks.',
].join(' ');

async function main() {
  const directory = workDirectory('load');
  const databasePath = join(directory, 'promptsheon.db');
  const tripwire = await startModelTripwire();
  const secrets = runSecrets();
  const serverOptions = {
    workDirectory: directory, databasePath, casPath: join(directory, 'cas'), secrets, tripwireUrl: tripwire.url,
    port: await freePort(), rateLimitMax: UNTHROTTLED_RATE_LIMIT, probeIntervalMs: 1_000,
  };
  let server = await ServerProcess.start(serverOptions);
  try {
    const tenant = await bootstrapTenant(server.baseUrl, Object.values(secrets));
    const literalSecrets = [...Object.values(secrets), tenant.apiKey];
    const client = new AuditedClient(server.baseUrl, { apiKey: tenant.apiKey, secrets: literalSecrets });
    const fixtures = await seedFixtures(client);

    const admitted = [];
    const operations = buildRequestMix(client, fixtures, admitted);
    const pick = weightedPicker(operations, seededRandom(SEED));
    await runPool({ concurrency: CONCURRENCY, total: WARMUP_REQUESTS, task: async () => { await pick().run(); } });

    const recorder = new LoadRecorder();
    await runPool({
      concurrency: CONCURRENCY,
      durationMs: DURATION_MS,
      task: async () => {
        const operation = pick();
        recorder.record(operation.name, operation.kind, await operation.run());
      },
    });
    const load = recorder.summary();
    const queue = await settleQueue(databasePath, admitted, QUEUE_SETTLE_TIMEOUT_MS);
    const idempotency = await checkIdempotentAdmission(client, fixtures);

    const stopped = await server.stop('SIGTERM');
    const mainLog = server.log();
    // The rate-limit probe runs against the server's default per-caller budget.
    server = await ServerProcess.start({ ...serverOptions, rateLimitMax: undefined, label: 'rate-limit' });
    const rateLimit = await probeRateLimit(new AuditedClient(server.baseUrl, { apiKey: tenant.apiKey, secrets: literalSecrets }));
    await server.stop('SIGTERM');

    const violations = [...tenant.violations, ...client.violations, ...rateLimit.violations];
    const modelCalls = tripwire.hits();
    const leakedInLogs = logLeaks(mainLog + server.log(), literalSecrets);
    const admission = load.operations['POST execution-jobs']?.latencyMs ?? latencySummary([]);
    const checks = [
      check('Read p95 latency', load.readLatencyMs.p95 < THRESHOLDS.readP95Ms, `${load.readLatencyMs.p95} ms`, `< ${THRESHOLDS.readP95Ms} ms`),
      check('Write p95 latency', load.writeLatencyMs.p95 < THRESHOLDS.writeP95Ms, `${load.writeLatencyMs.p95} ms`, `< ${THRESHOLDS.writeP95Ms} ms`),
      check('Durable-job admission p95 latency', admission.p95 < THRESHOLDS.admissionP95Ms, `${admission.p95} ms`, `< ${THRESHOLDS.admissionP95Ms} ms`),
      check('Non-2xx rate', load.errorRate < THRESHOLDS.errorRate, load.errorRate, `< ${THRESHOLDS.errorRate}`),
      check('5xx responses under load', load.serverErrors === 0, load.serverErrors, '0'),
      check('Network errors under load', load.networkErrors === 0, load.networkErrors, '0'),
      check('Throughput', load.throughputPerSecond >= THRESHOLDS.minThroughputPerSecond, `${load.throughputPerSecond} req/s`, `>= ${THRESHOLDS.minThroughputPerSecond} req/s`),
      check('Every admitted job settled', queue.settled === queue.admitted && queue.pending === 0, `${queue.settled}/${queue.admitted} settled, ${queue.pending} pending`, 'all settled, 0 pending'),
      check('Every job ran exactly once', queue.multipleAttempts === 0 && queue.duplicateKeys === 0, `${queue.multipleAttempts} re-run, ${queue.duplicateKeys} duplicate keys`, '0 and 0'),
      check('Job errors leak nothing', queue.errorLeaks.length === 0, queue.errorLeaks.length, '0'),
      check('Idempotent re-submission returns the same job', idempotency.sameJob && idempotency.conflictStatus === 409, `same job: ${idempotency.sameJob}, changed body: ${idempotency.conflictStatus}`, 'same job; 409 on changed body'),
      check('Rate limit answers 429, never 5xx', rateLimit.limited > 0 && rateLimit.serverErrors === 0 && rateLimit.allowed <= DEFAULT_RATE_LIMIT_PER_MINUTE, `${rateLimit.allowed} allowed, ${rateLimit.limited} limited, ${rateLimit.serverErrors} 5xx`, `<= ${DEFAULT_RATE_LIMIT_PER_MINUTE} allowed per minute, rest 429, 0 5xx`),
      check('Every 429 carries Retry-After', rateLimit.limited > 0 && rateLimit.missingRetryAfter === 0, `${rateLimit.missingRetryAfter} missing`, '0 missing'),
      check('Address limit answers 429 to unauthenticated floods', rateLimit.addressLimited > 0 && rateLimit.addressServerErrors === 0, `${rateLimit.addressLimited} limited, ${rateLimit.addressServerErrors} 5xx`, '> 0 limited, 0 5xx'),
      check('Graceful stop after load (SIGTERM)', stopped.graceful, `exit ${stopped.code ?? stopped.signal} in ${stopped.elapsedMs} ms, shutdown ${stopped.graceful ? 'completed' : 'did not complete'}`, 'shutdown completes, exit 0'),
      check('No leak or non-envelope error in any response', violations.length === 0, violations.length === 0 ? `0 of ${client.audited} responses` : violations.slice(0, 5), '0'),
      check('No run secret in server logs', leakedInLogs === 0, leakedInLogs, '0'),
      check('No model call', modelCalls === 0, modelCalls, '0'),
    ];
    const passed = publishResult('load', {
      environment: environmentInfo(),
      command: 'pnpm -s load',
      description: `${CONCURRENCY} concurrent clients for ${DURATION_MS / 1_000} s after ${WARMUP_REQUESTS} warm-up requests, on a fixed request mix (seed ${SEED}) of ${operations.length} operations across health, workspaces, datasets and cases, manifests, agent specifications, executions, autonomy, decisions, inbox and durable-job admission. Admitted jobs are claimed by the server's own durable worker and fail closed for want of a model key, which exercises claim, run and transition without a model.`,
      concurrency: CONCURRENCY,
      load,
      queue,
      rateLimit: { ...rateLimit, violations: rateLimit.violations.length },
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

/** The same key and body admits once; the same key with a different body is refused. */
async function checkIdempotentAdmission(client, { workspaceId, agentHash }) {
  const body = { agentHash, inputs: { question: 'idempotent' }, idempotencyKey: 'load-idempotent' };
  const path = `/api/workspaces/${workspaceId}/execution-jobs`;
  const first = await client.request('POST', path, { body });
  const second = await client.request('POST', path, { body });
  const conflict = await client.request('POST', path, { body: { ...body, inputs: { question: 'changed' } } });
  return { sameJob: first.status === 202 && second.json?.id === first.json?.id, conflictStatus: conflict.status };
}

/**
 * One caller sends more than its per-minute budget; then unauthenticated
 * requests exceed the per-address budget. Every refusal must be a 429.
 */
async function probeRateLimit(client) {
  const statuses = {};
  let missingRetryAfter = 0;
  const started = performance.now();
  await runPool({
    concurrency: 10,
    total: RATE_LIMIT_PROBE_REQUESTS,
    task: async () => {
      const response = await client.request('GET', '/api/workspaces');
      statuses[response.status] = (statuses[response.status] ?? 0) + 1;
      if (response.status === 429 && !response.headers.get('retry-after')) missingRetryAfter += 1;
    },
  });
  const addressStatuses = {};
  // The address budget is ten caller budgets; the authenticated probe above already spent some of it.
  await runPool({
    concurrency: 20,
    total: DEFAULT_RATE_LIMIT_PER_MINUTE * 10 + 100,
    task: async () => {
      const response = await client.request('GET', '/api/workspaces', { auth: false });
      addressStatuses[response.status] = (addressStatuses[response.status] ?? 0) + 1;
      if (response.status === 429 && !response.headers.get('retry-after')) missingRetryAfter += 1;
    },
  });
  const serverErrors = (counts) => Object.entries(counts).filter(([status]) => Number(status) >= 500 || Number(status) === 0).reduce((sum, [, count]) => sum + count, 0);
  return {
    elapsedMs: round(performance.now() - started),
    statuses,
    addressStatuses,
    allowed: statuses[200] ?? 0,
    limited: statuses[429] ?? 0,
    serverErrors: serverErrors(statuses),
    addressLimited: addressStatuses[429] ?? 0,
    addressServerErrors: serverErrors(addressStatuses),
    missingRetryAfter,
    violations: client.violations,
  };
}

await main();
