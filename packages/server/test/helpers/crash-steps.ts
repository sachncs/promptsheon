import { appendFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { DurableExecutionWorker, type ExecutionWorkHandler } from '../../src/application/durable-execution-worker.js';
import { ExecutionCheckpointRepo } from '../../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../../src/repos/execution-job.js';

/** Lease short enough that a test notices a dead worker quickly. */
export const CRASH_LEASE_MS = 300;

/**
 * A two-step job that journals each step the way the executor does: a step
 * with a completed checkpoint is skipped. Every step start is appended to
 * `markerPath`, so the test can count what ran. With `hangInB`, step B never
 * finishes: the worker running it is killed there.
 */
export function crashSteps(markerPath: string, hangInB: boolean): ExecutionWorkHandler {
  return {
    run: async (job, context) => {
      const done = new Set((await context.checkpoint.list(job.id)).filter((entry) => entry.state === 'completed').map((entry) => entry.stepId));
      for (const step of ['a', 'b']) {
        if (done.has(step)) continue;
        appendFileSync(markerPath, `${step}\n`);
        if (step === 'b' && hangInB) await new Promise(() => undefined);
        await context.checkpoint.save({ executionId: job.id, stepId: step, state: 'completed', output: step, metadata: {} });
      }
      return { ok: true };
    },
  };
}

/** A worker on the file database at `dbPath`, polling fast and leasing for {@link CRASH_LEASE_MS}. */
export function crashWorker(dbPath: string, workerId: string, handler: ExecutionWorkHandler): { worker: DurableExecutionWorker; db: Database.Database } {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const worker = new DurableExecutionWorker(
    new ExecutionJobRepo(db),
    handler,
    { workerId, maxConcurrency: 1, pollMs: 10, leaseMs: CRASH_LEASE_MS, maxBackoffMs: 1, random: () => 0 },
    new ExecutionCheckpointRepo(db),
  );
  return { worker, db };
}
