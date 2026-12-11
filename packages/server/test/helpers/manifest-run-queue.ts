import type Database from 'better-sqlite3';
import { DurableExecutionService } from '../../src/application/durable-execution-service.js';
import type { DurableExecutionWorker, ExecutionWorkerOptions } from '../../src/application/durable-execution-worker.js';
import type { ExecutionService, ManifestRunQueue } from '../../src/application/execution-service.js';
import { ExecutionCheckpointRepo } from '../../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../../src/repos/execution-job.js';

/** A running manifest-run queue over a test database, and the service built on it. */
export interface ManifestRunQueueHarness<S extends ExecutionService> {
  service: S;
  jobs: ExecutionJobRepo;
  durable: DurableExecutionService;
  worker: DurableExecutionWorker;
  stop(): Promise<void>;
}

/**
 * Start the durable queue that runs manifest runs, as the server composes it:
 * `build` receives the queue and returns the {@link ExecutionService} whose
 * `runAttempt` the worker calls. The worker polls every 5 ms so tests stay
 * fast; `workerOptions` overrides that and the other worker defaults.
 */
export function startManifestRunQueue<S extends ExecutionService>(
  db: Database.Database,
  build: (queue: ManifestRunQueue) => S,
  workerOptions: Partial<ExecutionWorkerOptions> = {},
): ManifestRunQueueHarness<S> {
  const jobs = new ExecutionJobRepo(db);
  const durable = new DurableExecutionService(
    jobs,
    { get: async () => { throw new Error('agent specifications are not used by manifest runs'); } },
    { execute: async () => { throw new Error('agent specifications are not used by manifest runs'); } },
    new ExecutionCheckpointRepo(db),
  );
  const service = build(durable);
  const worker = durable.createWorker({
    pollMs: 5,
    ...workerOptions,
    manifestRuns: { run: (job, context) => service.runAttempt(job, context) },
  });
  worker.start();
  return { service, jobs, durable, worker, stop: () => worker.stop() };
}
