#!/usr/bin/env node
// Fault run: `pnpm -s fault`. Injects faults into a real server and checks it
// degrades gracefully: malformed and oversized requests, client aborts, a
// database write lock held by another process, a full disk, a read-only
// database, SIGTERM under load and with a durable job running, and SIGKILL in
// the middle of a durable job followed by a restart. A full run writes
// docs/operations/load-soak-fault/fault.json and re-renders the report.
//
// The durable-job scenarios hold a job running with the in-system chaos
// injector (POST /api/admin/chaos/inject, a `timeout` that delays the node
// before any model call). Production refuses the injector, so those two
// scenarios boot the server in development mode; every other scenario runs in
// production mode.
//
// FAULT_ONLY=malformedRequests,diskFull (scenario function names) runs a subset
// while investigating. A subset run prints its checks and writes its result to
// <tmpdir>/promptsheon-unpublished/fault.json, replacing the previous subset
// run's (and removing the one-file temp directories older runs left); only a
// full run publishes.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, openSync, closeSync, rmSync, writeSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AuditedClient, Database, ServerProcess, bootstrapTenant, check, environmentInfo, findLeaks, freePort, isErrorEnvelope,
  logLeaks, manifestWithNode, publishResult, removeDirectory, round, runPool, runSecrets, seedFixtures, sleep,
  startModelTripwire, workDirectory, writeUnpublishedResult,
} from './load-harness.mjs';

/** Longest a graceful shutdown may take. The durable worker waits up to 30 s for running jobs; this run's jobs stop sooner. */
const SHUTDOWN_GRACE_MS = 30_000;
/**
 * Durable job lease of the SIGKILL scenario's server: the shared default
 * (`DEFAULT_EXECUTION_LEASE_MS`), passed as `PROMPTSHEON_EXECUTION_LEASE_MS`
 * so the server and these expectations cannot drift apart. The server renews
 * it every third of the lease while the job runs.
 */
const DURABLE_LEASE_MS = 30_000;
/** Slack on top of the lease for a killed job's recovery: the restart, a queue poll and the failed retry. */
const RECOVERY_SLACK_MS = 60_000;
/**
 * SQLite busy timeout of the locked scenario's server: the shared default
 * (`DEFAULT_DB_BUSY_TIMEOUT_MS`), passed as `PROMPTSHEON_DB_BUSY_TIMEOUT_MS`
 * so the server and these expectations cannot drift apart.
 */
const BUSY_TIMEOUT_MS = 250;
/**
 * Slack on top of the busy timeout for one locked request: the HTTP round
 * trip, plus one more busy wait if the request is queued behind another
 * request's on the blocked event loop.
 */
const BUSY_SLACK_MS = 1_000;
/** How long the blocker keeps the lock after the refused write, so the reads and health check land under it. */
const LOCK_HOLD_AFTER_WRITE_MS = 2_000;
/** What a write refused by the lock answers (`DATABASE_BUSY` contract, docs/operations/evidence.md). */
const DATABASE_BUSY = { status: 503, code: 'DATABASE_BUSY', retryAfter: '1' };
const RAM_DISK_SECTORS = 65_536; // 32 MiB in 512-byte sectors.
const ABORTED_CLIENTS = 50;
/** macOS disk tools, by absolute path so no PATH entry can stand in for them. */
const HDIUTIL = '/usr/bin/hdiutil';
const DISKUTIL = '/usr/sbin/diskutil';
/** Writes sent to a full disk: until this many are refused, or this many in all. */
const REFUSED_WRITES_WANTED = 5;
const MAX_WRITES_ON_FULL_DISK = 500;

const tripwire = await startModelTripwire();
const scenarios = [];
const clients = [];
const logs = [];

/** Starts a server on a fresh database, onboards an admin and seeds fixtures. */
async function startTenantServer(label, { mode = 'production', directory = workDirectory(`fault-${label}`), probeIntervalMs = 500, extraEnv = {}, rateLimitMax = 1_000_000 } = {}) {
  const secrets = runSecrets();
  const options = {
    workDirectory: directory, databasePath: join(directory, 'promptsheon.db'), casPath: join(directory, 'cas'), secrets,
    tripwireUrl: tripwire.url, port: await freePort(), rateLimitMax, probeIntervalMs, mode, label,
    extraEnv: mode === 'development' ? { PROMPTSHEON_CHAOS_ENABLED: 'true', ...extraEnv } : extraEnv,
  };
  const server = await ServerProcess.start(options);
  const tenant = await bootstrapTenant(server.baseUrl, Object.values(secrets));
  const literals = [...Object.values(secrets), tenant.apiKey];
  const client = new AuditedClient(server.baseUrl, { apiKey: tenant.apiKey, secrets: literals });
  clients.push(client, { violations: tenant.violations, audited: 1 });
  const fixtures = await seedFixtures(client, { cases: 5 });
  return { server, options, tenant, client, fixtures, directory, literals };
}

/** Raw HTTP request on its own socket (no keep-alive), so the client side closes deterministically. */
function rawRequest(baseUrl, { method = 'GET', path, headers = {}, body, abortAfterMs, abortAfterBytes }) {
  return new Promise((resolveRequest) => {
    const url = new URL(path, baseUrl);
    const started = performance.now();
    const request = httpRequest({ host: url.hostname, port: url.port, method, path: url.pathname + url.search, headers, agent: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolveRequest({ status: response.statusCode, text, ms: performance.now() - started, headers: response.headers }));
      response.on('error', () => resolveRequest({ status: response.statusCode, text, aborted: true }));
    });
    request.on('error', (error) => resolveRequest({ status: 0, error: error.code ?? error.message, text: '' }));
    if (abortAfterMs !== undefined) setTimeout(() => { request.destroy(); resolveRequest({ status: 0, aborted: true, text: '' }); }, abortAfterMs);
    if (body !== undefined) {
      if (abortAfterBytes !== undefined) {
        request.write(body.subarray(0, abortAfterBytes));
        setTimeout(() => { request.destroy(); resolveRequest({ status: 0, aborted: true, text: '' }); }, 50);
        return;
      }
      request.end(body);
    } else {
      request.end();
    }
  });
}

/** Audits a raw response the way AuditedClient audits its own. */
function auditRaw(client, label, path, response) {
  if (response.status === 0) return;
  let json;
  try {
    json = response.text ? JSON.parse(response.text) : undefined;
  } catch {
    json = undefined;
  }
  client.audit({ method: 'RAW', path, status: response.status, text: response.text, json, allowCredential: false, label });
}

function socketHandles(sample) {
  return sample.handles['TCPSocketWrap'] ?? 0;
}

async function stopAndCollect(context, signal = 'SIGTERM') {
  const stopped = await context.server.stop(signal);
  logs.push({ text: context.server.log(), literals: context.literals });
  return stopped;
}

function scenario(title, description, checks) {
  scenarios.push({ title, description, checks });
}

function skipped(title, description, reason) {
  scenarios.push({ title, description, skipped: reason, checks: [] });
}

// ---------------------------------------------------------------------------

async function malformedRequests() {
  const context = await startTenantServer('malformed');
  const { server, client, fixtures } = context;
  try {
    const cases = [];
    const send = async (name, options, expected) => {
      const response = await client.request(options.method ?? 'POST', options.path ?? '/api/datasets', { ...options, label: name });
      cases.push({ name, status: response.status, expected, ok: expected.includes(response.status) });
    };
    const json = { 'content-type': 'application/json' };
    await send('Truncated JSON', { rawBody: '{"capabilityId":', headers: json }, [400]);
    await send('Empty JSON body', { rawBody: '', headers: json }, [400, 422]);
    await send('JSON array instead of object', { rawBody: '[1,2,3]', headers: json }, [400, 422]);
    await send('Wrong field types', { body: { capabilityId: 42, name: ['x'] } }, [400, 422]);
    await send('Unknown content type', { rawBody: 'name=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, [415]);
    await send('Prototype pollution key', { rawBody: '{"__proto__":{"admin":true},"name":"x"}', headers: json }, [400, 422]);
    await send('Body over the 2 MiB limit', { rawBody: JSON.stringify({ name: 'x'.repeat(3 * 1024 * 1024) }), headers: json }, [413]);
    await send('Deeply nested JSON', { rawBody: `${'['.repeat(100_000)}${']'.repeat(100_000)}`, headers: json }, [400, 413, 422]);
    await send('Invalid UTF-8 in JSON', { rawBody: Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]), headers: json }, [400, 422]);
    await send('Case on a malformed dataset id', { path: '/api/datasets/%00%ff/cases', body: { inputs: 'x', expected: 'y' } }, [400, 404]);
    await send('Case with oversized description', { path: `/api/datasets/${fixtures.datasetId}/cases`, body: { inputs: 'x', expected: 'y', description: 'd'.repeat(5_000) } }, [400, 422]);
    await send('Query with negative page size', { method: 'GET', path: '/api/datasets?pageSize=-1' }, [400, 422]);
    await send('Unknown route', { method: 'GET', path: '/api/does-not-exist' }, [404]);
    await send('Unsupported method on a route', { method: 'PATCH', path: '/api/health' }, [404, 405]);
    await send('No credential', { method: 'GET', path: '/api/workspaces', auth: false }, [401]);
    await send('Forged credential', { method: 'GET', path: '/api/workspaces', auth: false, headers: { authorization: 'Bearer pk_forgedforgedforgedforgedforgedforged' } }, [401]);
    await send('Path traversal in a parameter', { method: 'GET', path: '/api/datasets/..%2f..%2fetc%2fpasswd' }, [400, 404]);
    await send('Job with a malformed agent hash', { path: `/api/workspaces/${fixtures.workspaceId}/execution-jobs`, body: { agentHash: 'not-a-hash', inputs: {}, idempotencyKey: 'k' } }, [400, 422]);
    const oversizedHeader = await rawRequest(server.baseUrl, { path: '/api/health', headers: { 'x-filler': 'h'.repeat(64 * 1024) } });
    cases.push({ name: 'Request header over the 16 KiB limit', status: oversizedHeader.status, expected: [431], ok: oversizedHeader.status === 431 });
    const health = await client.request('GET', '/api/health');
    const wrong = cases.filter((item) => !item.ok);
    scenario('Malformed and oversized requests', 'Each request is malformed, oversized, unauthenticated or aimed at a route that does not exist. Each must be refused with the expected 4xx and the error envelope, and the server must stay healthy.', [
      check('Every malformed request gets its expected 4xx', wrong.length === 0, wrong.length === 0 ? `${cases.length} of ${cases.length}` : wrong.map((item) => `${item.name}: ${item.status} (expected ${item.expected.join('/')})`).join('; '), 'expected status for each'),
      check('No 5xx for malformed input', cases.every((item) => item.status < 500 && item.status !== 0), cases.filter((item) => item.status >= 500 || item.status === 0).length, '0'),
      check('Server healthy afterwards', health.status === 200, health.status, '200'),
    ]);
    return { cases };
  } finally {
    await stopAndCollect(context);
    removeDirectory(context.directory);
  }
}

async function clientAborts() {
  const context = await startTenantServer('aborts');
  const { server, client, tenant, fixtures } = context;
  try {
    const baseline = await server.sampleAfterGc();
    const auth = { authorization: `Bearer ${tenant.apiKey}` };
    const streams = Array.from({ length: ABORTED_CLIENTS }, () => rawRequest(server.baseUrl, { path: `/api/events/org:${tenant.organizationId}`, headers: { ...auth, accept: 'text/event-stream' }, abortAfterMs: 300 }));
    const runs = Array.from({ length: ABORTED_CLIENTS }, (_, index) => rawRequest(server.baseUrl, {
      method: 'POST', path: '/api/executions', headers: { ...auth, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: Buffer.from(JSON.stringify({ manifestHash: fixtures.manifestHash, inputs: { input: `abort ${index}` }, preview: true })), abortAfterMs: 20,
    }));
    const upload = Buffer.from(JSON.stringify({ inputs: 'u'.repeat(1_500_000), expected: 'y' }));
    const uploads = Array.from({ length: ABORTED_CLIENTS }, () => rawRequest(server.baseUrl, {
      method: 'POST', path: `/api/datasets/${fixtures.datasetId}/cases`, headers: { ...auth, 'content-type': 'application/json', 'content-length': String(upload.length) },
      body: upload, abortAfterBytes: 64 * 1024,
    }));
    await Promise.all([...streams, ...runs, ...uploads]);
    await sleep(2_000);
    const after = await server.sampleAfterGc();
    const health = await client.request('GET', '/api/health');
    // Aborted runs are cancelled, not left queued or running.
    const db = new Database(context.options.databasePath, { readonly: true });
    const stuck = db.prepare("SELECT COUNT(*) AS count FROM execution_jobs WHERE kind = 'manifest-run' AND state IN ('queued', 'running')").get().count;
    db.close();
    scenario('Client aborts mid-request and mid-stream', `${ABORTED_CLIENTS} event streams closed by the client after 300 ms, ${ABORTED_CLIENTS} streamed manifest runs abandoned after 20 ms, and ${ABORTED_CLIENTS} 1.5 MB uploads cut after 64 KiB. Server sockets, handles and heap must return to their baseline, and abandoned runs must not stay queued or running.`, [
      check('Server sockets back to baseline', socketHandles(after) <= socketHandles(baseline), `${socketHandles(baseline)} → ${socketHandles(after)}`, `<= ${socketHandles(baseline)}`),
      check('Active handles back to baseline', Object.values(after.handles).reduce((a, b) => a + b, 0) <= Object.values(baseline.handles).reduce((a, b) => a + b, 0) + 2, `${Object.values(baseline.handles).reduce((a, b) => a + b, 0)} → ${Object.values(after.handles).reduce((a, b) => a + b, 0)}`, 'baseline + 2'),
      check('Heap after GC within 16 MB of baseline', after.heapUsed - baseline.heapUsed < 16 * 1024 * 1024, `${round((after.heapUsed - baseline.heapUsed) / 1024 / 1024)} MB`, '< 16 MB'),
      check('Abandoned runs are not left queued or running', stuck === 0, stuck, '0'),
      check('Server healthy afterwards', health.status === 200, health.status, '200'),
    ]);
  } finally {
    await stopAndCollect(context);
    removeDirectory(context.directory);
  }
}

async function databaseLocked() {
  const context = await startTenantServer('locked', { extraEnv: { PROMPTSHEON_DB_BUSY_TIMEOUT_MS: String(BUSY_TIMEOUT_MS) } });
  const { client, fixtures, options } = context;
  const casesPath = `/api/datasets/${fixtures.datasetId}/cases`;
  try {
    const before = await client.request('POST', casesPath, { body: { inputs: 'before', expected: 'lock' } });
    const blocker = new Database(options.databasePath);
    blocker.pragma('busy_timeout = 0');
    blocker.exec('BEGIN EXCLUSIVE');
    let write;
    let read;
    let health;
    try {
      [write, read, health] = await Promise.all([
        client.request('POST', casesPath, { body: { inputs: 'during', expected: 'lock' } }),
        (async () => { await sleep(200); return client.request('GET', casesPath); })(),
        (async () => { await sleep(400); return client.request('GET', '/api/health'); })(),
      ]);
      await sleep(Math.max(0, LOCK_HOLD_AFTER_WRITE_MS - write.ms));
    } finally {
      blocker.exec('ROLLBACK');
      blocker.close();
    }
    const after = await client.request('POST', casesPath, { body: { inputs: 'after', expected: 'lock' } });
    const cases = await client.request('GET', casesPath);
    // `{ items, total }`; the default page holds every case this scenario wrote.
    const caseList = Array.isArray(cases.json?.items) ? cases.json.items : [];
    const casesWith = (inputs) => caseList.filter((item) => JSON.stringify(item?.inputs) === JSON.stringify(inputs)).length;
    const keptDuring = casesWith('during');
    const keptAfter = casesWith('after');
    const retryAfter = write.headers.get('retry-after');
    const answerLimitMs = BUSY_TIMEOUT_MS + BUSY_SLACK_MS;
    scenario('Database write lock held by another process', `Another process holds an exclusive SQLite lock for longer than the server's ${BUSY_TIMEOUT_MS} ms busy timeout (\`PROMPTSHEON_DB_BUSY_TIMEOUT_MS\`). A write must be refused with \`${DATABASE_BUSY.status} ${DATABASE_BUSY.code}\`, \`Retry-After: ${DATABASE_BUSY.retryAfter}\` and \`nothingKept: true\`, in an error envelope that names no SQLite internals; the refused write must leave no row, and writes must succeed once the lock is released. better-sqlite3 is synchronous, so while a write waits on the lock the event loop is blocked; the read and health latencies below measure that stall, which the busy timeout bounds.`, [
      check('Write before the lock succeeds', before.status === 201, before.status, '201'),
      check('Write under the lock is refused as database busy', write.status === DATABASE_BUSY.status && write.json?.error?.code === DATABASE_BUSY.code && isErrorEnvelope(write.json), `${write.status} ${write.json?.error?.code ?? ''} after ${round(write.ms)} ms`, `${DATABASE_BUSY.status} with { error: { code: '${DATABASE_BUSY.code}', message } }`),
      check('Refusal asks the client to retry after a second', retryAfter === DATABASE_BUSY.retryAfter, retryAfter ?? '(none)', `Retry-After: ${DATABASE_BUSY.retryAfter}`),
      check('Refusal says nothing was kept', write.json?.error?.nothingKept === true, String(write.json?.error?.nothingKept), 'nothingKept: true'),
      check('Write under the lock gives up within the busy timeout', write.ms < answerLimitMs, `${round(write.ms)} ms`, `< ${answerLimitMs} ms`),
      check('Reads still answer under the lock', read.status === 200 && read.ms < answerLimitMs, `${read.status} in ${round(read.ms)} ms`, `200 in < ${answerLimitMs} ms`),
      check('Health still answers under the lock', health.status === 200 && health.ms < answerLimitMs, `${health.status} in ${round(health.ms)} ms`, `200 in < ${answerLimitMs} ms`),
      check('Write after the lock is released succeeds', after.status === 201, after.status, '201'),
      check('The refused write left no row', cases.status === 200 && keptAfter === 1 && keptDuring === 0, `${keptDuring} refused and ${keptAfter} later cases kept, of ${caseList.length}`, '0 refused, 1 later'),
    ]);
  } finally {
    await stopAndCollect(context);
    removeDirectory(context.directory);
  }
}

function attachRamDisk() {
  const device = execFileSync(HDIUTIL, ['attach', '-nomount', `ram://${RAM_DISK_SECTORS}`], { encoding: 'utf8' }).trim().split(/\s+/)[0];
  const name = `PSFault${process.pid}`;
  execFileSync(DISKUTIL, ['erasevolume', 'HFS+', name, device], { stdio: 'ignore' });
  return { device, mountPoint: `/Volumes/${name}` };
}

/** Writes to `path` until the volume refuses more; returns the bytes written. */
function fillDisk(path) {
  const fd = openSync(path, 'w');
  let written = 0;
  try {
    // Large chunks first, then small ones for the last partial blocks; a write
    // of zero bytes or an ENOSPC means the volume is full.
    for (const size of [256 * 1024, 4096, 512]) {
      const chunk = Buffer.alloc(size, 1);
      for (;;) {
        let count;
        try {
          count = writeSync(fd, chunk);
        } catch (error) {
          if (error.code !== 'ENOSPC') throw error;
          break;
        }
        if (count === 0) break;
        written += count;
      }
    }
  } finally {
    closeSync(fd);
  }
  return written;
}

async function diskFull() {
  const title = 'Disk full';
  const description = 'The database and content store live on a 32 MiB RAM disk that is then filled to the last byte. Writes must fail with a 5xx error envelope naming no paths or SQLite internals, reads must keep answering, the server must stay up, and writes must succeed again once space is freed.';
  if (process.platform !== 'darwin') {
    skipped(title, description, 'the RAM disk is created with macOS hdiutil/diskutil; on other systems run this scenario on a small tmpfs.');
    return;
  }
  const disk = attachRamDisk();
  let context;
  try {
    context = await startTenantServer('disk-full', { directory: disk.mountPoint });
    const { client, fixtures, server } = context;
    const filler = join(disk.mountPoint, 'filler.bin');
    fillDisk(filler);
    // SQLite first reuses free pages inside its files, so writes succeed until those run out too.
    const writes = [];
    let refused = 0;
    for (let index = 0; index < MAX_WRITES_ON_FULL_DISK && refused < REFUSED_WRITES_WANTED; index += 1) {
      const response = await client.request('POST', `/api/datasets/${fixtures.datasetId}/cases`, { body: { inputs: `full ${index} ${'p'.repeat(64 * 1024)}`, expected: 'y' } });
      writes.push(response);
      if (response.status !== 201) refused += 1;
    }
    const failedWrites = writes.filter((response) => response.status >= 500);
    const badFailures = failedWrites.filter((response) => !isErrorEnvelope(response.json));
    const read = await client.request('GET', `/api/datasets/${fixtures.datasetId}/cases`);
    const health = await client.request('GET', '/api/health');
    const aliveWhileFull = server.alive();
    rmSync(filler);
    await sleep(500);
    const after = await client.request('POST', `/api/datasets/${fixtures.datasetId}/cases`, { body: { inputs: 'after', expected: 'space' } });
    const statuses = {};
    for (const response of writes) statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    scenario(title, description, [
      check('Writes on a full disk fail with a 5xx envelope', failedWrites.length > 0 && badFailures.length === 0, Object.entries(statuses).map(([status, count]) => `${status}×${count}`).join(' '), 'some 5xx, every one an envelope'),
      check('No write on a full disk reports success it did not make', writes.every((response) => response.status === 201 || response.status >= 500), writes.filter((response) => response.status !== 201 && response.status < 500).length, '0'),
      check('Reads still answer on a full disk', read.status === 200, read.status, '200'),
      check('Health answers on a full disk', health.status === 200 || health.status === 503, health.status, '200 or 503'),
      check('Server stays up on a full disk', aliveWhileFull && server.alive(), aliveWhileFull && server.alive() ? 'up' : 'exited', 'up'),
      check('Writes succeed once space is freed', after.status === 201, after.status, '201'),
    ]);
  } finally {
    if (context) await stopAndCollect(context);
    try {
      execFileSync(HDIUTIL, ['detach', disk.device, '-force'], { stdio: 'ignore' });
    } catch {
      // Already detached.
    }
  }
}

async function readOnlyDatabase() {
  const context = await startTenantServer('read-only');
  const { options } = context;
  await stopAndCollect(context);
  const files = [options.databasePath, `${options.databasePath}-wal`, `${options.databasePath}-shm`].filter((path) => existsSync(path));
  for (const path of files) chmodSync(path, 0o444);
  chmodSync(options.workDirectory, 0o555);
  let outcome;
  let log = '';
  // The restarted server's log, HOME and TMPDIR go to a writable directory of
  // their own: in the read-only one, the log could not even be opened and the
  // server would never run, so the scenario would pass without testing it.
  const runDirectory = workDirectory('fault-read-only-run');
  try {
    const server = new ServerProcess({ ...options, workDirectory: runDirectory, label: 'read-only-restart' });
    try {
      await server.spawn();
      outcome = { started: true };
      await server.stop('SIGTERM');
    } catch {
      outcome = { started: false, exit: server.exit };
    }
    log = server.log();
  } finally {
    chmodSync(options.workDirectory, 0o755);
    for (const path of files) chmodSync(path, 0o644);
    removeDirectory(context.directory);
    removeDirectory(runDirectory);
  }
  logs.push({ text: log, literals: context.literals });
  scenario('Read-only database at startup', 'The database files and their directory are made read-only and the server is restarted on them. It must refuse to start (fail fast with a non-zero exit) rather than serve traffic it cannot persist, and its output must carry no secret.', [
    // A process that never ran has no exit; only a real non-zero exit counts.
    check('Server refuses to start on a read-only database', outcome.started === false && typeof outcome.exit?.code === 'number' && outcome.exit.code !== 0, outcome.started ? 'started' : outcome.exit ? `exit ${outcome.exit.code ?? outcome.exit.signal}` : 'never ran', 'non-zero exit before ready'),
    check('Startup failure output carries no secret', logLeaks(log, context.literals) === 0, logLeaks(log, context.literals), '0'),
  ]);
}

async function sigtermUnderLoad() {
  const context = await startTenantServer('sigterm');
  const { server, client, tenant, fixtures } = context;
  const outcomes = { completed: 0, notReady: 0, refused: 0, cut: 0, serverErrors: 0 };
  const auth = { authorization: `Bearer ${tenant.apiKey}` };
  const streams = Array.from({ length: 5 }, () => rawRequest(server.baseUrl, { path: `/api/events/org:${tenant.organizationId}`, headers: { ...auth, accept: 'text/event-stream' } }));
  await sleep(300);
  let stopping;
  let stopped;
  const load = runPool({
    concurrency: 32,
    durationMs: 3_000,
    task: async (index) => {
      const response = index % 3 === 0
        ? await client.request('POST', `/api/datasets/${fixtures.datasetId}/cases`, { body: { inputs: `sigterm ${index}`, expected: 'y' } })
        : await client.request('GET', `/api/datasets/${fixtures.datasetId}/cases`);
      if (response.status >= 200 && response.status < 300) outcomes.completed += 1;
      else if (response.status === 503) outcomes.notReady += 1;
      else if (response.status >= 500) outcomes.serverErrors += 1;
      else if (response.status === 0 && response.error === 'ECONNREFUSED') outcomes.refused += 1;
      else if (response.status === 0) outcomes.cut += 1;
      if (response.status === 0 || stopping) await sleep(20);
    },
  });
  await sleep(800);
  stopping = server.stop('SIGTERM', SHUTDOWN_GRACE_MS + 10_000);
  stopped = await stopping;
  await load;
  const streamEnds = await Promise.race([Promise.all(streams).then(() => 'ended'), sleep(5_000).then(() => 'hanging')]);
  logs.push({ text: server.log(), literals: context.literals });
  removeDirectory(context.directory);
  scenario('SIGTERM under load', '32 clients read and write while 5 event streams are open; SIGTERM arrives mid-load. The shutdown must complete (in-flight requests answered, streams ended) and exit 0 within the grace period. Requests that reach the server after it stopped listening are refused at connect, which a load balancer retries elsewhere.', [
      check('Shutdown completes and exits 0', stopped.graceful, `exit ${stopped.code ?? stopped.signal}, shutdown ${stopped.graceful ? 'completed' : 'did not complete'}`, 'exit 0 after server.stopped'),
      check('Shutdown within the grace period', !stopped.timedOut && stopped.elapsedMs < SHUTDOWN_GRACE_MS, `${stopped.elapsedMs} ms`, `< ${SHUTDOWN_GRACE_MS} ms`),
      check('No 5xx other than 503 during shutdown', outcomes.serverErrors === 0, outcomes.serverErrors, '0'),
      check('No accepted request cut mid-flight', outcomes.cut === 0, `${outcomes.completed} answered, ${outcomes.notReady} answered 503, ${outcomes.refused} refused at connect, ${outcomes.cut} cut`, '0 cut'),
      check('Open event streams are ended, not left hanging', streamEnds === 'ended', streamEnds, 'ended'),
  ]);
}

/** Starts a streamed-off manifest run held in its node by a chaos delay; resolves once the job is running. */
async function startHeldRun(context, delayMs) {
  const { client, fixtures, server, tenant, options } = context;
  const manifest = await client.request('POST', '/api/manifests', { body: manifestWithNode(fixtures.capabilityId, 'held', { totalTimeoutMs: 600_000 }) });
  const inject = await client.request('POST', '/api/admin/chaos/inject', { body: { nodeId: 'held', kind: 'timeout', delayMs, hitCount: 1 } });
  if (manifest.status !== 201 || inject.status !== 200) throw new Error(`could not prepare a held run: manifest ${manifest.status}, chaos ${inject.status}`);
  const caller = rawRequest(server.baseUrl, {
    method: 'POST', path: '/api/executions',
    headers: { authorization: `Bearer ${tenant.apiKey}`, 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ manifestHash: manifest.json.hash, inputs: { input: 'held' }, preview: true })),
  });
  const db = new Database(options.databasePath, { readonly: true });
  try {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const job = db.prepare("SELECT id, state FROM execution_jobs WHERE kind = 'manifest-run' ORDER BY created_at DESC LIMIT 1").get();
      if (job?.state === 'running') return { jobId: job.id, caller };
      if (Date.now() > deadline) throw new Error('the held run never started');
      await sleep(50);
    }
  } finally {
    db.close();
  }
}

function readJob(databasePath, jobId) {
  const db = new Database(databasePath, { readonly: true });
  try {
    const job = db.prepare('SELECT state, attempts, lease_owner AS leaseOwner, error FROM execution_jobs WHERE id = ?').get(jobId);
    const attempts = db.prepare('SELECT attempt, outcome FROM execution_attempts WHERE job_id = ? ORDER BY attempt').all(jobId);
    return { ...job, attemptOutcomes: attempts.map((attempt) => `${attempt.attempt}:${attempt.outcome ?? 'open'}`) };
  } finally {
    db.close();
  }
}

function executionRecordCount(databasePath, jobId) {
  const db = new Database(databasePath, { readonly: true });
  try {
    // A manifest run's job id is its execution id.
    return db.prepare('SELECT COUNT(*) AS count FROM executions WHERE id = ?').get(jobId).count;
  } finally {
    db.close();
  }
}

async function sigtermWithRunningJob() {
  const context = await startTenantServer('sigterm-job', { mode: 'development' });
  const { server, options } = context;
  const { jobId, caller } = await startHeldRun(context, 3_000);
  const stopped = await server.stop('SIGTERM', SHUTDOWN_GRACE_MS + 30_000);
  const callerOutcome = await Promise.race([caller, sleep(5_000).then(() => ({ status: 'hanging' }))]);
  if (typeof callerOutcome.status === 'number' && callerOutcome.status > 0) auditRaw(context.client, 'POST /api/executions (during shutdown)', '/api/executions', callerOutcome);
  const job = readJob(options.databasePath, jobId);
  logs.push({ text: server.log(), literals: context.literals });
  removeDirectory(context.directory);
  scenario('SIGTERM with a durable job running and a caller waiting on it', 'A manifest run is held in its node by a 3 s chaos delay while its caller waits for the result; SIGTERM arrives. The shutdown must hand the job back to the queue (it resumes on the next start), answer or close the waiting caller, and exit 0 within the grace period.', [
    check('Shutdown completes and exits 0', stopped.graceful, `exit ${stopped.code ?? stopped.signal}, shutdown ${stopped.graceful ? 'completed' : 'did not complete'}`, 'exit 0 after server.stopped'),
    check('Shutdown within the grace period', !stopped.timedOut && stopped.elapsedMs < SHUTDOWN_GRACE_MS, `${stopped.elapsedMs} ms`, `< ${SHUTDOWN_GRACE_MS} ms`),
    check('Running job handed back to the queue', job.state === 'queued' && job.leaseOwner === null, `${job.state}, lease ${job.leaseOwner ?? 'released'}`, 'queued, lease released'),
    check('Waiting caller is answered or closed', callerOutcome.status !== 'hanging', callerOutcome.status === 0 ? 'connection closed' : String(callerOutcome.status), 'not left hanging'),
    check('Waiting caller gets no 5xx other than 503', !(callerOutcome.status >= 500 && callerOutcome.status !== 503), String(callerOutcome.status), 'not 500'),
  ]);
}

async function sigkillMidJob() {
  const context = await startTenantServer('sigkill', { mode: 'development', extraEnv: { PROMPTSHEON_EXECUTION_LEASE_MS: String(DURABLE_LEASE_MS) } });
  const { server, options } = context;
  const { jobId } = await startHeldRun(context, 600_000);
  const killed = await server.stop('SIGKILL');
  const afterKill = readJob(options.databasePath, jobId);
  const killedAt = Date.now();
  const restarted = await ServerProcess.start({ ...options, label: 'sigkill-restart', port: await freePort() });
  let recovered;
  try {
    const deadline = Date.now() + DURABLE_LEASE_MS + RECOVERY_SLACK_MS;
    for (;;) {
      recovered = readJob(options.databasePath, jobId);
      if (!['queued', 'running'].includes(recovered.state) || Date.now() > deadline) break;
      await sleep(1_000);
    }
  } finally {
    await restarted.stop('SIGTERM');
    logs.push({ text: server.log() + restarted.log(), literals: context.literals });
  }
  const recoveryMs = Date.now() - killedAt;
  const records = executionRecordCount(options.databasePath, jobId);
  const errorLeaks = findLeaks(recovered.error ?? '', context.literals);
  removeDirectory(context.directory);
  scenario('SIGKILL in the middle of a durable job, then restart', `A manifest run is held in its node; the server is killed with SIGKILL and restarted on the same database. The job must still be leased to the dead worker, then be recovered once its ${DURABLE_LEASE_MS / 1_000} s lease (\`PROMPTSHEON_EXECUTION_LEASE_MS\`), no longer renewed by the dead worker, expires: the interrupted attempt is recorded as lease-expired and the job runs again to a terminal state (here it fails closed for want of a model key). It must not be lost, run twice at once or record its execution twice.`, [
    check('Process was killed', killed.signal === 'SIGKILL', killed.signal ?? killed.code, 'SIGKILL'),
    check('Job still leased to the dead worker after the kill', afterKill.state === 'running' && afterKill.leaseOwner !== null, `${afterKill.state}, leased: ${afterKill.leaseOwner !== null}`, 'running, leased'),
    check('Job recovered to a terminal state after restart', !['queued', 'running'].includes(recovered.state), `${recovered.state} after ${round(recoveryMs / 1_000, 1)} s`, `terminal within ${(DURABLE_LEASE_MS + RECOVERY_SLACK_MS) / 1_000} s (lease + ${RECOVERY_SLACK_MS / 1_000} s)`),
    check('Interrupted attempt recorded as lease-expired', recovered.attemptOutcomes[0] === '1:lease-expired', recovered.attemptOutcomes.join(', '), '1:lease-expired, then one more attempt'),
    check('Execution recorded at most once', records <= 1, records, '<= 1'),
    check('Recovered job error leaks nothing', errorLeaks.length === 0, errorLeaks.join(', ') || 'none', 'none'),
  ]);
}

// ---------------------------------------------------------------------------

const started = performance.now();
const failures = [];
const all = [malformedRequests, clientAborts, databaseLocked, diskFull, readOnlyDatabase, sigtermUnderLoad, sigtermWithRunningJob, sigkillMidJob];
// FAULT_ONLY=name,name runs a subset while investigating; only a run of them all is published.
const only = (process.env['FAULT_ONLY'] ?? '').split(',').map((name) => name.trim()).filter(Boolean);
const unknown = only.filter((name) => !all.some((candidate) => candidate.name === name));
if (unknown.length > 0) {
  await tripwire.close();
  throw new Error(`FAULT_ONLY names unknown scenarios: ${unknown.join(', ')} (known: ${all.map((candidate) => candidate.name).join(', ')})`);
}
const selected = only.length > 0 ? all.filter((candidate) => only.includes(candidate.name)) : all;
const fullRun = selected.length === all.length;
try {
  for (const run of selected) {
    try {
      await run();
    } catch (error) {
      failures.push(`${run.name}: ${error.message}`);
      scenarios.push({ title: run.name, description: 'The scenario could not run to completion.', checks: [check('Scenario ran', false, error.message, 'completes')] });
    }
  }
} finally {
  await ServerProcess.killAll();
  await tripwire.close();
}

const responseViolations = clients.flatMap((client) => client.violations);
const auditedResponses = clients.reduce((sum, client) => sum + client.audited, 0);
const leakedInLogs = logs.reduce((sum, entry) => sum + logLeaks(entry.text, entry.literals), 0);
scenario('Leakage across every fault', 'Every response of every scenario is audited for stack traces, file paths, SQL or SQLite internals and credentials, and every API error must be the error envelope. Server logs must never contain a run secret, and no scenario may reach a model.', [
  check('No leak or non-envelope error in any response', responseViolations.length === 0, responseViolations.length === 0 ? `0 of ${auditedResponses} responses` : responseViolations.slice(0, 8), '0'),
  check('No run secret in server logs', leakedInLogs === 0, leakedInLogs, '0'),
  check('No model call', tripwire.hits() === 0, tripwire.hits(), '0'),
]);

const result = {
  environment: environmentInfo(),
  command: fullRun ? 'pnpm -s fault' : `FAULT_ONLY=${selected.map((run) => run.name).join(',')} pnpm -s fault`,
  description: `${selected.length} fault scenarios on freshly booted servers, ${round((performance.now() - started) / 60_000, 1)} min in total (the longest part is the SIGKILL scenario waiting out the durable lease).`,
  scenarios,
};
const passed = fullRun ? publishResult('fault', result) : writeUnpublishedResult('fault', result);
if (failures.length > 0) console.error(failures.join('\n'));
process.exitCode = passed && scenarios.every((item) => item.checks.every((entry) => entry.passed)) ? 0 : 1;
