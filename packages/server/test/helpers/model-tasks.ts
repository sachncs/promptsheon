import type Database from 'better-sqlite3';
import { DurableExecutionService } from '../../src/application/durable-execution-service.js';
import type { DurableExecutionWorker, ExecutionWorkerOptions } from '../../src/application/durable-execution-worker.js';
import { ModelTaskService, modelTaskProgressData, type ModelTaskDeps } from '../../src/application/model-task-service.js';
import { AutonomyGovernor } from '../../src/application/autonomy-governor.js';
import { AuditChain } from '../../src/audit/chain.js';
import { DecisionStore } from '../../src/repos/decisions.js';
import { ExecutionCheckpointRepo } from '../../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../../src/repos/execution-job.js';
import { RunEventRepo } from '../../src/repos/run-event.js';

/** A running model-task queue over a test database, and the service on it. */
export interface ModelTaskHarness {
  service: ModelTaskService;
  durable: DurableExecutionService;
  jobs: ExecutionJobRepo;
  worker: DurableExecutionWorker;
  /** Where the service records its decisions. */
  decisions: DecisionStore;
  /** Start another worker on the same queue, as a second server or a restart does. */
  startWorker(options?: Partial<ExecutionWorkerOptions>): DurableExecutionWorker;
  stop(): Promise<void>;
}

/**
 * Start the durable queue that runs model tasks, as the server composes it:
 * progress is journaled in the database's run events, and each task runs
 * through `runners`. The worker polls every 5 ms so tests stay fast.
 */
export function startModelTasks(
  db: Database.Database,
  runners: ModelTaskDeps['runners'],
  workerOptions: Partial<ExecutionWorkerOptions> = {},
): ModelTaskHarness {
  const jobs = new ExecutionJobRepo(db);
  const events = new RunEventRepo(db);
  const durable = new DurableExecutionService(
    jobs,
    { get: async () => { throw new Error('agent specifications are not used by model tasks'); } },
    { execute: async () => { throw new Error('manifests are not used by model tasks'); } },
    new ExecutionCheckpointRepo(db),
  );
  const decisions = new DecisionStore(db);
  const service = new ModelTaskService({
    jobs: durable,
    runners,
    decisions: new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false) }),
    progress: {
      publish: (organizationId, jobId, event) => {
        events.append(organizationId, jobId, { type: 'progress', executionId: jobId, data: modelTaskProgressData(jobId, event), timestamp: new Date().toISOString() });
      },
      read: (organizationId, jobId) => events.listAfter(organizationId, jobId, 0).map((event) => event.data),
    },
  });
  durable.serveModelTasks({ run: (job, context) => service.runJob(job, context), timedOut: (job, cause) => service.recordTimedOut(job, cause) });
  const startWorker = (options: Partial<ExecutionWorkerOptions> = {}): DurableExecutionWorker => {
    const started = durable.createWorker({ pollMs: 5, ...workerOptions, ...options });
    started.start();
    return started;
  };
  const worker = startWorker();
  return { service, durable, jobs, worker, decisions, startWorker, stop: () => worker.stop() };
}
