import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { DurableExecutionWorker, type ExecutionWorkHandler, type ExecutionWorkerOptions } from '../src/application/durable-execution-worker.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

const hash = (value: string): string => value.repeat(64).slice(0, 64);

/** A short lease and its heartbeat, so a test sees several leases go by in well under a second. */
const LEASE_MS = 200;
const HEARTBEAT_MS = 50;

const timing: ExecutionWorkerOptions = {
  workerId: 'unset', maxConcurrency: 1, pollMs: 5, leaseMs: LEASE_MS, heartbeatMs: HEARTBEAT_MS, maxExecutionMs: 10_000, maxBackoffMs: 1, random: () => 0,
};

/** What SQLite throws when another connection holds the write lock past the busy timeout. */
function busyError(): Error {
  return new Database.SqliteError('database is locked', 'SQLITE_BUSY');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Moves the fake clock on a poll at a time until `check` holds, running every
 * timer that falls due in order, and returns how long that took. The clock
 * moves only here, so a loaded machine cannot stall a heartbeat past its
 * lease mid-test; what such a stall does is tested on its own, below.
 */
async function advanceUntil(check: () => boolean, limitMs = LEASE_MS * 20): Promise<number> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start >= limitMs) throw new Error('condition was not reached');
    await vi.advanceTimersByTimeAsync(timing.pollMs);
  }
  return Date.now() - start;
}

describe('durable job leases', () => {
  let db: Database.Database;
  let jobs: ExecutionJobRepo;
  const started: DurableExecutionWorker[] = [];

  const startWorker = (workerId: string, run: ExecutionWorkHandler['run'], repo: ExecutionJobRepo = jobs): DurableExecutionWorker => {
    const worker = new DurableExecutionWorker(repo, { run }, { ...timing, workerId });
    started.push(worker);
    worker.start();
    return worker;
  };

  const enqueue = (key: string) => jobs.enqueue({
    organizationId: 'org1', workspaceId: 'ws1', agentHash: hash('a'), inputHash: hash(key), inputJson: '{}', idempotencyKey: key,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    jobs = new ExecutionJobRepo(db);
  });

  afterEach(async () => {
    // stop() waits on timers for running handlers to drain, so the fake clock moves until it returns.
    let stopped = false;
    const stopping = Promise.all(started.splice(0).map((worker) => worker.stop())).finally(() => { stopped = true; });
    while (!stopped) await vi.advanceTimersByTimeAsync(timing.pollMs);
    await stopping;
    vi.useRealTimers();
  });

  it('hands the job of a worker that died to another worker once its lease lapses', async () => {
    const job = enqueue('dead-worker');
    // A worker claims the job and is then killed: it never renews, finishes or hands the job back.
    expect(jobs.claimNext('dead-worker', LEASE_MS)?.id).toBe(job.id);

    let survivorRuns = 0;
    startWorker('survivor', async () => {
      survivorRuns += 1;
      return { ok: true };
    });
    // Up to the moment the lease lapses, the job is still the dead worker's.
    await vi.advanceTimersByTimeAsync(LEASE_MS - 1);
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'running', leaseOwner: 'dead-worker' });

    const reclaimedAfterMs = LEASE_MS - 1 + await advanceUntil(() => jobs.get('org1', job.id).state === 'completed');
    expect(reclaimedAfterMs).toBeGreaterThanOrEqual(LEASE_MS);
    expect(reclaimedAfterMs).toBeLessThanOrEqual(LEASE_MS + timing.pollMs);
    expect(survivorRuns).toBe(1);
    expect(jobs.get('org1', job.id)).toMatchObject({ attempts: 2, resultJson: JSON.stringify({ ok: true }) });
    const outcomes = db.prepare('SELECT attempt, outcome FROM execution_attempts WHERE job_id = ? ORDER BY attempt').all(job.id);
    expect(outcomes).toEqual([{ attempt: 1, outcome: 'lease-expired' }, { attempt: 2, outcome: 'completed' }]);
  });

  it('never lets another worker take a live job that runs for many leases', async () => {
    const job = enqueue('long-run');
    let ownerRuns = 0;
    let ownerAborted = false;
    startWorker('owner', async (_claimed, context) => {
      ownerRuns += 1;
      await sleep(LEASE_MS * 5);
      ownerAborted = context.signal.aborted;
      return { by: 'owner' };
    });
    await advanceUntil(() => jobs.get('org1', job.id).state === 'running');
    let thiefRuns = 0;
    startWorker('thief', async () => {
      thiefRuns += 1;
      return { by: 'thief' };
    });

    // Every poll of the thief, at every moment of the run, finds the lease held by the owner.
    const owners = new Set<string | null>();
    await advanceUntil(() => {
      const current = jobs.get('org1', job.id);
      if (current.state === 'running') owners.add(current.leaseOwner);
      return current.state === 'completed';
    });
    expect([...owners]).toEqual(['owner']);
    expect({ ownerRuns, thiefRuns, ownerAborted }).toEqual({ ownerRuns: 1, thiefRuns: 0, ownerAborted: false });
    expect(jobs.get('org1', job.id)).toMatchObject({ attempts: 1, resultJson: JSON.stringify({ by: 'owner' }) });
  });

  it('stops a worker whose lease lapsed while its process stalled, and keeps only the new owner\'s work', async () => {
    const job = enqueue('stalled');
    let ownerAborted = false;
    startWorker('owner', async (_claimed, context) => {
      await new Promise((resolve) => {
        setTimeout(resolve, LEASE_MS * 5);
        context.signal.addEventListener('abort', resolve, { once: true });
      });
      ownerAborted = context.signal.aborted;
      return { by: 'owner' };
    });
    await advanceUntil(() => jobs.get('org1', job.id).state === 'running');

    // The owner's process stalls for longer than a lease: its clock moves on
    // but none of its timers, its heartbeat among them, gets to run. No lease
    // can survive that; another server takes the job over in the meantime.
    vi.setSystemTime(Date.now() + LEASE_MS + 1);
    expect(jobs.claimNext('other-server', LEASE_MS)).toMatchObject({ id: job.id, leaseOwner: 'other-server', attempts: 2 });

    // Once the owner wakes, its first heartbeat finds the lease fenced off and stops the attempt,
    // whose late result cannot overwrite the job the other server now runs.
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(ownerAborted).toBe(true);
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'running', leaseOwner: 'other-server', attempts: 2, resultJson: null });
    expect(jobs.renewLease('org1', job.id, { owner: 'other-server', attempt: 2 }, LEASE_MS)).toBe(true);
    const outcomes = db.prepare('SELECT attempt, worker_id AS workerId, outcome FROM execution_attempts WHERE job_id = ? ORDER BY attempt').all(job.id);
    expect(outcomes).toEqual([
      { attempt: 1, workerId: 'owner', outcome: 'lease-expired' },
      { attempt: 2, workerId: 'other-server', outcome: null },
    ]);
  });

  it('keeps running a live job through a renewal the locked database refused', async () => {
    const job = enqueue('busy-renewal');
    let refusals = 0;
    // The first renewal finds the database locked; later ones go through.
    const flaky = Object.create(jobs) as ExecutionJobRepo;
    flaky.renewLease = (...args: Parameters<ExecutionJobRepo['renewLease']>) => {
      if (refusals === 0) {
        refusals += 1;
        throw busyError();
      }
      return jobs.renewLease(...args);
    };
    let aborted: boolean | undefined;
    startWorker('owner', async (_claimed, context) => {
      await sleep(LEASE_MS * 2);
      aborted = context.signal.aborted;
      return { ok: true };
    }, flaky);
    await advanceUntil(() => ['completed', 'timed-out'].includes(jobs.get('org1', job.id).state));
    expect(refusals).toBe(1);
    expect(aborted).toBe(false);
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'completed', attempts: 1 });
  });

  it('gives a job up once its lease has gone unrenewed for a whole lease', async () => {
    enqueue('locked-out');
    // Right after the claim the database locks for good: the worker can neither renew its lease,
    // read whether it still holds it, nor sweep expired leases, so only its own count of the
    // time since its last renewal can tell it the lease may have lapsed.
    let locked = false;
    const stuck = Object.create(jobs) as ExecutionJobRepo;
    stuck.claimNext = (...args: Parameters<ExecutionJobRepo['claimNext']>) => {
      const claimed = jobs.claimNext(...args);
      locked ||= claimed !== null;
      return claimed;
    };
    stuck.requeueExpired = (...args: Parameters<ExecutionJobRepo['requeueExpired']>) => {
      if (locked) throw busyError();
      return jobs.requeueExpired(...args);
    };
    stuck.renewLease = () => { throw busyError(); };
    stuck.holdsLease = () => { throw busyError(); };
    let gaveUpAt: number | undefined;
    const worker = new DurableExecutionWorker(stuck, {
      run: async (_claimed, context) => {
        await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
        gaveUpAt ??= Date.now();
        return { ok: true };
      },
    }, { ...timing, workerId: 'locked-out' });
    started.push(worker);
    const claimedAt = Date.now();
    worker.start();
    await advanceUntil(() => gaveUpAt !== undefined);
    // Not before the lease could have lapsed, and at the first heartbeat after it did.
    expect(gaveUpAt! - claimedAt).toBeGreaterThanOrEqual(LEASE_MS);
    expect(gaveUpAt! - claimedAt).toBeLessThanOrEqual(LEASE_MS + HEARTBEAT_MS);
  });

  it('keeps the result of a run whose completion first found the database locked', async () => {
    const job = enqueue('busy-completion');
    let refusals = 0;
    const flaky = Object.create(jobs) as ExecutionJobRepo;
    flaky.transition = (...args: Parameters<ExecutionJobRepo['transition']>) => {
      if (args[3] === 'completed' && refusals < 2) {
        refusals += 1;
        throw busyError();
      }
      return jobs.transition(...args);
    };
    startWorker('owner', async () => ({ kept: true }), flaky);
    await advanceUntil(() => jobs.get('org1', job.id).state === 'completed');
    expect(refusals).toBe(2);
    expect(jobs.get('org1', job.id)).toMatchObject({ attempts: 1, resultJson: JSON.stringify({ kept: true }) });
  });

  it('rejects a heartbeat that would renew the lease less than twice before it lapses', () => {
    const handler = { run: async () => ({}) };
    expect(() => new DurableExecutionWorker(jobs, handler, { ...timing, heartbeatMs: LEASE_MS / 2 + 1 })).toThrow('heartbeatMs');
    expect(() => new DurableExecutionWorker(jobs, handler, { ...timing, heartbeatMs: 0 })).toThrow('heartbeatMs');
    expect(() => new DurableExecutionWorker(jobs, handler, { ...timing, heartbeatMs: LEASE_MS / 2 })).not.toThrow();
  });
});
