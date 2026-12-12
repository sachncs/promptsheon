import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { ExecutionJobRepo, ExecutionLeaseLostError } from '../src/repos/execution-job.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { DurableExecutionWorker, ExecutionPausedError, ExecutionWorkError } from '../src/application/durable-execution-worker.js';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

const hash = (value: string): string => value.repeat(64).slice(0, 64);

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not reached');
}

describe('DurableExecutionWorker', () => {
  let db: Database.Database;
  let jobs: ExecutionJobRepo;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    jobs = new ExecutionJobRepo(db);
  });

  it('rejects invalid backoff and organization concurrency limits', () => {
    const handler = { run: async () => ({}) };
    const base = { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1 };
    expect(() => new DurableExecutionWorker(jobs, handler, { ...base, maxBackoffMs: -1 })).toThrow('maxBackoffMs');
    expect(() => new DurableExecutionWorker(jobs, handler, { ...base, maxConcurrencyPerOrganization: 0 })).toThrow('maxConcurrencyPerOrganization');
  });

  it('stops a superseded attempt from checkpointing or completing a job another worker now runs', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('fenced'), inputJson: '{}', idempotencyKey: 'fenced' });
    const checkpoints = new ExecutionCheckpointRepo(db);
    let takeOver!: () => void;
    const tookOver = new Promise<void>((resolve) => { takeOver = resolve; });
    let saveError: unknown;
    let aborted = false;
    const worker = new DurableExecutionWorker(jobs, {
      async run(claimed, context) {
        await tookOver;
        try {
          await context.checkpoint.save({ executionId: claimed.id, stepId: 'step', state: 'completed', output: 'zombie', metadata: {} });
        } catch (error) {
          saveError = error;
        }
        aborted = context.signal.aborted;
        return { ok: 'zombie' };
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 60_000, maxBackoffMs: 1, random: () => 0 }, checkpoints);
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'running');

    // The lease is lost (a stalled process, say) and another worker claims the job.
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();
    const replacement = jobs.claimNext('worker-2', 60_000)!;
    checkpoints.save({ executionId: job.id, stepId: 'step', state: 'completed', output: 'live', metadata: {} }, { owner: 'worker-2', attempt: replacement.attempts });
    takeOver();
    await waitFor(() => saveError !== undefined);
    await worker.stop();

    expect(saveError).toBeInstanceOf(ExecutionLeaseLostError);
    expect(aborted).toBe(true);
    const current = jobs.get('org1', job.id);
    expect(current).toMatchObject({ state: 'running', leaseOwner: 'worker-2', resultJson: null });
    expect(checkpoints.list(job.id).map((checkpoint) => checkpoint.output)).toEqual(['live']);
  });

  it('stops an attempt soon after another process cancels its job', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('remote-cancel'), inputJson: '{}', idempotencyKey: 'remote-cancel' });
    let abortedAt = 0;
    const worker = new DurableExecutionWorker(jobs, {
      run: async (_claimed, context) => new Promise((resolve) => {
        context.signal.addEventListener('abort', () => { abortedAt = Date.now(); resolve({}); });
      }),
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 300_000, ownershipCheckMs: 10, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'running');

    // Another process cancels through its own repo; this worker's in-memory controller is not involved.
    const cancelledAt = Date.now();
    new ExecutionJobRepo(db).cancel('org1', job.id);
    await waitFor(() => abortedAt > 0);
    await worker.stop();

    expect(abortedAt - cancelledAt).toBeLessThan(250);
    expect(jobs.get('org1', job.id).state).toBe('cancelled');
  });

  it('rejects a non-positive ownership check interval', () => {
    const base = { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1 };
    expect(() => new DurableExecutionWorker(jobs, { run: async () => ({}) }, { ...base, ownershipCheckMs: 0 })).toThrow('ownershipCheckMs');
  });

  it('refuses the result of a superseded attempt that finishes without checkpointing', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('late'), inputJson: '{}', idempotencyKey: 'late' });
    let takeOver!: () => void;
    const tookOver = new Promise<void>((resolve) => { takeOver = resolve; });
    let finished = false;
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        await tookOver;
        finished = true;
        return { ok: 'zombie' };
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 60_000, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'running');
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();
    jobs.claimNext('worker-2', 60_000);
    takeOver();
    await waitFor(() => finished);
    await worker.stop();
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'running', leaseOwner: 'worker-2', resultJson: null });
  });

  it('fails a job when its result cannot be persisted as JSON', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('circular'), inputJson: '{}', idempotencyKey: 'circular' });
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        const result: { self?: unknown } = {};
        result.self = result;
        return result;
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();
    expect(jobs.get('org1', job.id).error).toContain('could not be persisted');
  });

  it('bounds shutdown when active work ignores cancellation', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('shutdown'), inputJson: '{}', idempotencyKey: 'shutdown' });
    const worker = new DurableExecutionWorker(jobs, {
      run: async () => new Promise(() => undefined),
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 10, shutdownTimeoutMs: 20, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'running');
    const startedAt = Date.now();
    await worker.stop();
    expect(Date.now() - startedAt).toBeLessThan(200);
  });

  it('enforces bounded concurrency', async () => {
    const queued = ['1', '2', '3', '4'].map((value) => jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash(value), inputJson: '{}', idempotencyKey: value }));
    let active = 0;
    let maximum = 0;
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active--;
        return { ok: true };
      },
    }, { workerId: 'worker-1', maxConcurrency: 2, pollMs: 2, leaseMs: 500, maxBackoffMs: 10, random: () => 0 });
    worker.start();
    await waitFor(() => queued.every((job) => jobs.get('org1', job.id).state === 'completed'));
    await worker.stop();
    expect(maximum).toBe(2);
  });

  it('retries classified failures with bounded attempts', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('retry'), inputJson: '{}', idempotencyKey: 'retry', maxAttempts: 2 });
    let calls = 0;
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        calls++;
        if (calls === 1) throw new ExecutionWorkError('provider unavailable', true);
        return { recovered: true };
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();
    expect(calls).toBe(2);
    expect(jobs.get('org1', job.id).attempts).toBe(2);
  });

  it('pauses a run its handler stops, and resumes it from its checkpoints without spending a retry', async () => {
    const checkpoints = new ExecutionCheckpointRepo(db);
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('pause'), inputJson: '{}', idempotencyKey: 'pause', maxAttempts: 1 });
    const seen: string[][] = [];
    const worker = new DurableExecutionWorker(jobs, {
      async run(claimed, context) {
        const done = (await context.checkpoint.list(claimed.id)).map((entry) => entry.stepId);
        seen.push(done);
        if (done.length === 0) {
          await context.checkpoint.save({ executionId: claimed.id, stepId: 'first', state: 'completed', output: '{}', metadata: {} });
          throw new ExecutionPausedError('drifted from the intent');
        }
        return { resumed: done };
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 }, checkpoints);
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'paused');
    const paused = jobs.get('org1', job.id);
    expect({ error: paused.error, lease: paused.leaseOwner, outcome: jobs.listAttempts('org1', job.id).map((attempt) => attempt.outcome) })
      .toEqual({ error: 'drifted from the intent', lease: null, outcome: ['paused'] });
    // A paused job stays out of the queue until a person resumes it.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(jobs.get('org1', job.id).state).toBe('paused');

    jobs.resume('org1', job.id);
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();
    expect(seen).toEqual([[], ['first']]);
    expect(JSON.parse(jobs.get('org1', job.id).resultJson ?? 'null')).toEqual({ resumed: ['first'] });
  });

  it('cancels a paused run, and refuses to resume one that is not paused', () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('pc'), inputJson: '{}', idempotencyKey: 'pc' });
    expect(() => jobs.resume('org1', job.id)).toThrow('was not in expected state paused');
    const claimed = jobs.claimNext('worker-1', 500);
    expect(claimed?.id).toBe(job.id);
    expect(() => jobs.pause('org1', job.id, { owner: 'worker-2', attempt: 1 }, 'stale')).toThrow(ExecutionLeaseLostError);
    jobs.pause('org1', job.id, { owner: 'worker-1', attempt: 1 }, 'drifted');
    expect(jobs.metrics('org1')).toMatchObject({ paused: 1, running: 0, queued: 0 });
    expect(jobs.cancel('org1', job.id).state).toBe('cancelled');
  });

  it('retries a retryable ProviderError and waits at least the provider-requested delay', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('rl'), inputJson: '{}', idempotencyKey: 'rl', maxAttempts: 3 });
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        throw new ProviderError({ provider: 'p', kind: 'rate_limited', message: 'slow down', retryAfterMs: 60_000 });
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const before = Date.now();
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'queued' && jobs.get('org1', job.id).attempts === 1);
    await worker.stop();
    const queued = jobs.get('org1', job.id);
    expect(queued.error).toContain('slow down');
    expect(Date.parse(queued.availableAt)).toBeGreaterThanOrEqual(before + 59_000);
  });

  it('fails a non-retryable ProviderError immediately without using remaining attempts', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('4xx'), inputJson: '{}', idempotencyKey: '4xx', maxAttempts: 3 });
    let calls = 0;
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        calls++;
        throw new ProviderError({ provider: 'p', kind: 'client_error', message: 'bad request', statusCode: 400 });
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();
    expect(calls).toBe(1);
  });

  it('renews a lease while a long attempt is still running', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('heartbeat'), inputJson: '{}', idempotencyKey: 'heartbeat' });
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        await new Promise((resolve) => setTimeout(resolve, 70));
        return { completed: true };
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 20, maxExecutionMs: 200, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();
    expect(jobs.get('org1', job.id).attempts).toBe(1);
  });

  it('fails a job when the maximum execution duration is exceeded', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('timeout'), inputJson: '{}', idempotencyKey: 'timeout' });
    const worker = new DurableExecutionWorker(jobs, {
      run(_job, context) {
        return new Promise((_, reject) => context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 10, maxExecutionMs: 35, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'timed-out');
    await worker.stop();
    expect(jobs.get('org1', job.id).error).toContain('maximum duration');
  });

  it('redacts and bounds untrusted provider errors in durable job state', async () => {
    const job = jobs.enqueue({
      organizationId: 'org1',
      workspaceId: 'ws1',
      agentHash: hash('a'),
      inputHash: hash('unsafe-error'),
      inputJson: '{}',
      idempotencyKey: 'unsafe-error',
      maxAttempts: 1,
    });
    const worker = new DurableExecutionWorker(jobs, {
      async run() {
        throw new Error(`provider apiKey=secret-value ${'x'.repeat(2_500)}`);
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    const failed = jobs.get('org1', job.id);
    expect(failed.error).not.toContain('secret-value');
    expect(failed.error?.length).toBeLessThanOrEqual(2_001);
    expect(failed.error?.endsWith('…')).toBe(true);
  });

  it('propagates cancellation to active work', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('cancel'), inputJson: '{}', idempotencyKey: 'cancel' });
    const worker = new DurableExecutionWorker(jobs, {
      run(_job, context) {
        return new Promise((_, reject) => context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      },
    }, { workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'running');
    worker.cancel('org1', job.id);
    await waitFor(() => jobs.get('org1', job.id).state === 'cancelled');
    await worker.stop();
    expect(jobs.get('org1', job.id).state).toBe('cancelled');
  });

  it('continues serving another organization when one organization is saturated', async () => {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws2', 'Workspace 2', '', 'org2', '2026-01-01', '2026-01-01')").run();
    const first = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('one'), inputJson: '{}', idempotencyKey: 'org-one' });
    const second = jobs.enqueue({ organizationId: 'org2', workspaceId: 'ws2', agentHash: hash('b'), inputHash: hash('two'), inputJson: '{}', idempotencyKey: 'org-two' });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const worker = new DurableExecutionWorker(jobs, {
      async run(job) {
        if (job.organizationId === 'org1') await hold;
        return { organizationId: job.organizationId };
      },
    }, { workerId: 'worker-1', maxConcurrency: 2, maxConcurrencyPerOrganization: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => jobs.get('org1', first.id).state === 'running' && jobs.get('org2', second.id).state === 'completed');
    release();
    await worker.stop();
  });

  it('shares a SQLite queue across workers without duplicate ownership', async () => {
    const queued = Array.from({ length: 250 }, (_, index) => jobs.enqueue({
      organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: String(index).padStart(64, '0'), inputJson: '{}', idempotencyKey: `workers-${index}`,
    }));
    const seen = new Set<string>();
    const run = async (job: { id: string }) => {
      if (seen.has(job.id)) throw new Error(`duplicate ownership: ${job.id}`);
      seen.add(job.id);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { ok: true };
    };
    const options = { maxConcurrency: 2, maxConcurrencyPerOrganization: 2, pollMs: 1, leaseMs: 500, maxBackoffMs: 1, random: () => 0 };
    const first = new DurableExecutionWorker(jobs, { run }, { ...options, workerId: 'worker-a' });
    const second = new DurableExecutionWorker(jobs, { run }, { ...options, workerId: 'worker-b' });
    first.start();
    second.start();
    await waitFor(() => queued.every((job) => jobs.get('org1', job.id).state === 'completed'));
    await Promise.all([first.stop(), second.stop()]);
    expect(seen.size).toBe(queued.length);
  });
  it('keeps one pending poll however many jobs have finished', async () => {
    const queued = Array.from({ length: 30 }, (_, index) => jobs.enqueue({
      organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: String(index).padStart(64, '0'), inputJson: '{}', idempotencyKey: `polls-${index}`,
    }));
    let polls = 0;
    const requeueExpired = jobs.requeueExpired.bind(jobs);
    jobs.requeueExpired = (now?: Date) => { polls++; return requeueExpired(now); };
    const pollMs = 20;
    const worker = new DurableExecutionWorker(jobs, { run: async () => ({ ok: true }) }, { workerId: 'worker-1', maxConcurrency: 4, pollMs, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    await waitFor(() => queued.every((job) => jobs.get('org1', job.id).state === 'completed'));
    polls = 0;
    const idleMs = 400;
    await new Promise((resolve) => setTimeout(resolve, idleMs));
    await worker.stop();
    // Each finished job used to start a poll loop of its own, so an idle worker
    // that had run 30 jobs polled about 31 times as often as it should.
    expect(polls).toBeLessThanOrEqual(idleMs / pollMs + 2);
  });

  it('survives a queue poll that fails, and claims work once the queue can be read again', async () => {
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash('locked'), inputJson: '{}', idempotencyKey: 'locked' });
    const requeueExpired = jobs.requeueExpired.bind(jobs);
    let failuresLeft = 2;
    jobs.requeueExpired = (now?: Date) => {
      if (failuresLeft > 0) {
        failuresLeft--;
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      return requeueExpired(now);
    };
    const warnings: Array<Record<string, unknown>> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const worker = new DurableExecutionWorker(jobs, { run: async () => ({ ok: true }) }, {
        workerId: 'worker-1', maxConcurrency: 1, pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0,
        logger: { warn: (data) => { warnings.push(data); } },
      });
      worker.start();
      await waitFor(() => jobs.get('org1', job.id).state === 'completed');
      await worker.stop();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(warnings.map((warning) => warning['failedPolls'])).toEqual([1, 2]);
  });

  describe('a job that runs out of time', () => {
    const limits = { maxConcurrency: 1, pollMs: 2, leaseMs: 60, maxExecutionMs: 60, maxBackoffMs: 1, random: () => 0 };
    /** Runs until its time runs out, then throws `cause`, after `beforeThrow` (another server acting, say). */
    const outlasting = (cause: Error, beforeThrow: () => void = () => undefined) => async (_job: unknown, context: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
      beforeThrow();
      throw cause;
    };

    it('is handed to the handler once, inside the transition that ends it timed out, with what the attempt threw', async () => {
      const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('t'), inputHash: hash('timed'), inputJson: '{}', idempotencyKey: 'timed', maxAttempts: 1 });
      const cause = new Error('stopped with $0.42 spent');
      const told: Array<{ state: string; cause: unknown }> = [];
      const worker = new DurableExecutionWorker(jobs, {
        run: outlasting(cause),
        timedOut: (ended, thrown) => { told.push({ state: ended.state, cause: thrown }); },
      }, { workerId: 'worker-1', ...limits });
      worker.start();
      await waitFor(() => jobs.get('org1', job.id).state === 'timed-out');
      await worker.stop();
      expect(told).toEqual([{ state: 'timed-out', cause }]);
    });

    it('is not handed to the handler when another server ended the job first', async () => {
      const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('r'), inputHash: hash('raced'), inputJson: '{}', idempotencyKey: 'raced', maxAttempts: 1 });
      let told = 0;
      const worker = new DurableExecutionWorker(jobs, {
        // Another server finds the lease expired and fails the job before this attempt can end it.
        run: outlasting(new Error('stopped'), () => {
          db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();
          jobs.requeueExpired();
        }),
        timedOut: () => { told += 1; },
      }, { workerId: 'worker-1', ...limits });
      worker.start();
      await waitFor(() => jobs.get('org1', job.id).state === 'failed');
      await new Promise((resolve) => setTimeout(resolve, 30));
      await worker.stop();
      expect(told).toBe(0);
      expect(jobs.get('org1', job.id).state).toBe('failed');
    });

    it('still ends timed out when the record fails, writing nothing of it, and says so', async () => {
      const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('f'), inputHash: hash('failing'), inputJson: '{}', idempotencyKey: 'failing', maxAttempts: 1 });
      const checkpoints = new ExecutionCheckpointRepo(db);
      const warnings: string[] = [];
      const worker = new DurableExecutionWorker(jobs, {
        run: outlasting(new Error('stopped')),
        timedOut: (ended) => {
          checkpoints.save({ executionId: ended.id, stepId: 'record', state: 'completed', output: 'half-written', metadata: {} });
          throw new Error('decision store unavailable');
        },
      }, { workerId: 'worker-1', ...limits, logger: { warn: (_data, message) => { warnings.push(message); } } });
      worker.start();
      await waitFor(() => jobs.get('org1', job.id).state === 'timed-out');
      await worker.stop();
      // What the record wrote before it failed went with the rolled-back transition.
      expect(checkpoints.list(job.id)).toEqual([]);
      expect(warnings).toEqual([expect.stringMatching(/could not be recorded/)]);
    });
  });
});
