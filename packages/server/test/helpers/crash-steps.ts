import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { DurableExecutionWorker, type ExecutionWorkHandler } from '../../src/application/durable-execution-worker.js';
import { ExecutionCheckpointRepo } from '../../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../../src/repos/execution-job.js';
import { ExecutionService } from '../../src/application/execution-service.js';
import type { ModelAdapter, ModelRequest } from '../../src/application/execution-ports.js';
import { ManifestGraphExecutor } from '../../src/agents/executor/executor.js';
import { SseHub } from '../../src/sse/hub.js';
import { ExecutionRepo } from '../../src/repos/execution.js';
import { ManifestRepo } from '../../src/repos/manifest.js';
import { TraceRepo } from '../../src/repos/trace.js';
import { buildTestConfig } from './config.js';
import { startManifestRunQueue } from './manifest-run-queue.js';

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

/** One model call a {@link manifestRunWorker} received: the node (its system prompt) and the whole prompt. */
export interface RecordedModelCall {
  node: string;
  input: string;
}

/** The model calls recorded at `markerPath`, in order. */
export function recordedModelCalls(markerPath: string): RecordedModelCall[] {
  if (!existsSync(markerPath)) return [];
  return readFileSync(markerPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as RecordedModelCall);
}

/**
 * A worker running manifest-run jobs through the real {@link ExecutionService}
 * and executor, on the file database at `dbPath`, leasing for
 * {@link CRASH_LEASE_MS}. Its model answers each node with "<node> output" and
 * appends every call to `markerPath`; a call for `hangIn` never returns, so the
 * worker running it can be killed there.
 */
export function manifestRunWorker(dbPath: string, workerId: string, markerPath: string, hangIn?: string): { worker: DurableExecutionWorker; db: Database.Database } {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const model: ModelAdapter = {
    provider: 'anthropic',
    async invoke(request: ModelRequest) {
      // The node's system prompt opens the prompt the executor builds.
      const node = request.input.split('\n')[0] ?? '';
      appendFileSync(markerPath, `${JSON.stringify({ node, input: request.input })}\n`);
      if (node === hangIn) await new Promise(() => undefined);
      return { text: `${node} output`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
    },
  };
  const executor = new ManifestGraphExecutor({
    // The model adapter answers every call, so no endpoint is reached; a closed port makes that certain.
    config: buildTestConfig({ baseUrls: { anthropic: 'http://127.0.0.1:9' } }),
    hub: new SseHub(),
    modelAdapter: model,
  });
  const traces = new TraceRepo(db);
  const { worker } = startManifestRunQueue(db, (queue) => new ExecutionService(
    new ManifestRepo(db),
    { findActiveByManifestHashInOrg: () => [] },
    traces,
    new ExecutionRepo(db),
    executor,
    () => null,
    queue,
  ), { workerId, maxConcurrency: 1, pollMs: 10, leaseMs: CRASH_LEASE_MS, maxBackoffMs: 1, random: () => 0 });
  return { worker, db };
}
