import type Database from 'better-sqlite3';
import { DurableExecutionService } from '../../src/application/durable-execution-service.js';
import type { DurableExecutionWorker, ExecutionWorkerOptions } from '../../src/application/durable-execution-worker.js';
import type { ExecutionService, ManifestRunQueue } from '../../src/application/execution-service.js';
import { ExecutionReplayService } from '../../src/application/execution-replay-service.js';
import { ManifestRunService } from '../../src/application/manifest-run-service.js';
import { ExecutionCheckpointRepo } from '../../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../../src/repos/execution-job.js';
import { ExecutionRepo } from '../../src/repos/execution.js';
import { ManifestRepo } from '../../src/repos/manifest.js';
import { RunEventRepo } from '../../src/repos/run-event.js';
import { TraceRepo } from '../../src/repos/trace.js';
import type { UserQuotaRepo } from '../../src/repos/user-quota.js';

/** A running manifest-run queue over a test database, and the service built on it. */
export interface ManifestRunQueueHarness<S extends ExecutionService> {
  service: S;
  jobs: ExecutionJobRepo;
  durable: DurableExecutionService;
  worker: DurableExecutionWorker;
  /** Follows and cancels the queue's runs, reading their events from the database's run-event journal. */
  manifestRuns: ManifestRunService;
  /** Replays executions on the queue; the service `build` returns records their lineage when given it. */
  replays: ExecutionReplayService;
  stop(): Promise<void>;
}

/**
 * Start the durable queue that runs manifest runs, as the server composes it:
 * `build` receives the queue and the replay service (to pass on as the
 * execution service's replay lineage) and returns the {@link ExecutionService}
 * whose `runAttempt` the worker calls. The worker polls every 5 ms so tests
 * stay fast; `workerOptions` overrides that and the other worker defaults.
 * With `quotas`, the queue refuses a run of a person at their daily quota.
 */
export function startManifestRunQueue<S extends ExecutionService>(
  db: Database.Database,
  build: (queue: ManifestRunQueue, replays: ExecutionReplayService) => S,
  workerOptions: Partial<ExecutionWorkerOptions> = {},
  quotas?: UserQuotaRepo,
): ManifestRunQueueHarness<S> {
  const jobs = new ExecutionJobRepo(db);
  const durable = new DurableExecutionService(
    jobs,
    { get: async () => { throw new Error('agent specifications are not used by manifest runs'); } },
    { execute: async () => { throw new Error('agent specifications are not used by manifest runs'); } },
    new ExecutionCheckpointRepo(db),
    undefined,
    undefined,
    undefined,
    undefined,
    quotas,
  );
  const events = new RunEventRepo(db);
  const traces = new TraceRepo(db);
  const manifestRuns = new ManifestRunService({
    jobs: durable,
    events: { read: (organizationId, jobId) => events.listAfter(organizationId, jobId, 0).map((event) => event.data) },
    traces: { latestOfJob: (organizationId, jobId, since) => traces.findLatestOfJobInOrg(jobId, organizationId, since)?.id ?? null },
  });
  const replays = new ExecutionReplayService(new ExecutionRepo(db), new ManifestRepo(db), durable, manifestRuns);
  const service = build(durable, replays);
  const worker = durable.createWorker({
    pollMs: 5,
    ...workerOptions,
    manifestRuns: { run: (job, context) => service.runAttempt(job, context) },
  });
  worker.start();
  return { service, jobs, durable, worker, manifestRuns, replays, stop: () => worker.stop() };
}
