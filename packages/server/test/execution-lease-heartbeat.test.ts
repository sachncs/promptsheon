import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not reached');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    jobs = new ExecutionJobRepo(db);
  });

  afterEach(async () => {
    await Promise.all(started.splice(0).map((worker) => worker.stop()));
  });

  it('hands the job of a worker that died to another worker within about one lease', async () => {
    const job = enqueue('dead-worker');
    // A worker claims the job and is then killed: it never renews, finishes or hands the job back.
    const claimedAt = Date.now();
    expect(jobs.claimNext('dead-worker', LEASE_MS)?.id).toBe(job.id);

    let survivorRuns = 0;
    startWorker('survivor', async () => {
      survivorRuns += 1;
      return { ok: true };
    });
    // Before the lease lapses, the job is still the dead worker's.
    await sleep(LEASE_MS / 2);
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'running', leaseOwner: 'dead-worker' });

    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    const reclaimedWithinMs = Date.now() - claimedAt;
    expect(reclaimedWithinMs).toBeLessThan(LEASE_MS * 4);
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
    await waitFor(() => jobs.get('org1', job.id).state === 'running');
    let thiefRuns = 0;
    startWorker('thief', async () => {
      thiefRuns += 1;
      return { by: 'thief' };
    });

    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    expect({ ownerRuns, thiefRuns, ownerAborted }).toEqual({ ownerRuns: 1, thiefRuns: 0, ownerAborted: false });
    expect(jobs.get('org1', job.id)).toMatchObject({ attempts: 1, resultJson: JSON.stringify({ by: 'owner' }) });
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
    await waitFor(() => ['completed', 'timed-out'].includes(jobs.get('org1', job.id).state));
    expect(refusals).toBe(1);
    expect(aborted).toBe(false);
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'completed', attempts: 1 });
  });

  it('gives a job up once its lease has gone unrenewed for a whole lease', async () => {
    enqueue('locked-out');
    const stuck = Object.create(jobs) as ExecutionJobRepo;
    stuck.renewLease = () => { throw busyError(); };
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
    await waitFor(() => gaveUpAt !== undefined);
    // Not before the lease could have lapsed, and soon after it did.
    expect(gaveUpAt! - claimedAt).toBeGreaterThanOrEqual(LEASE_MS);
    expect(gaveUpAt! - claimedAt).toBeLessThan(LEASE_MS * 3);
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
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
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
