import { z } from 'zod';
import { isTerminalExecutionState, NotFoundError, type ExecutionState } from '@promptsheon/shared';
import type { ExecutionJob, ModelTaskJob, ModelTaskName } from '../repos/execution-job.js';
import type { AutonomyGovernor } from './autonomy-governor.js';
import { ExecutionWorkError, type ExecutionWorkContext } from './durable-execution-worker.js';

/**
 * A model task that ended without a result, as a caller is answered: the
 * HTTP status and error code its route has always answered with, the
 * message, and any detail the error carries (an ontology's issues).
 */
export interface ModelTaskFailure {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** What a task is given for one run: its cancellation signal, and where to report what each model call cost. */
export interface ModelTaskRunContext {
  signal: AbortSignal;
  onSpent(costUsd: number): void;
}

/** Runs one kind of model task. */
export interface ModelTaskRunner {
  /**
   * Run the task for `organizationId` on `input`, as the job stored it, and
   * return its JSON-serializable result.
   */
  run(organizationId: string, input: unknown, context: ModelTaskRunContext): Promise<unknown>;
  /** The failure an expected error is answered with; null for an unexpected one. */
  failureOf(error: unknown): ModelTaskFailure | null;
}

/** Port for the durable queue that runs model-task jobs. */
export interface ModelTaskJobQueue {
  submitModelTask(input: { organizationId: string; actorId: string | null; task: ModelTaskName; input: unknown }): ModelTaskJob;
  findJob(organizationId: string, id: string): ExecutionJob | null;
  findLatestModelTaskOfActor(organizationId: string, actorId: string, tasks: readonly ModelTaskName[]): ModelTaskJob | null;
  cancelJob(organizationId: string, id: string): ExecutionJob;
  /** Resolves once the job ends; aborting `signal` first cancels the job. */
  waitForEnd(organizationId: string, id: string, signal?: AbortSignal): Promise<ExecutionJob>;
}

/** One step of a model task, as it reports it. */
export type ModelTaskProgressEvent = { kind: 'model-call'; calls: number; spentUsd: number };

/** Where a running task's progress is published, and read back from any server. */
export interface ModelTaskProgressLog {
  publish(organizationId: string, jobId: string, event: ModelTaskProgressEvent): void;
  /** The data of the job's stored events, oldest first; another organization's job reads as empty. */
  read(organizationId: string, jobId: string): unknown[];
}

/** Dependencies of {@link ModelTaskService}. */
export interface ModelTaskDeps {
  jobs: ModelTaskJobQueue;
  progress: ModelTaskProgressLog;
  decisions: Pick<AutonomyGovernor, 'recordPerson'>;
  /** The runner of each task; a task with none is refused when asked for. */
  runners: Partial<Record<ModelTaskName, ModelTaskRunner>>;
  logger?: { warn(data: Record<string, unknown>, message: string): void };
}

/** No runner serves the task on this server. */
/** Tasks whose input and result are the asking member's own: only they or an admin may read them. */
const PRIVATE_MODEL_TASKS: ReadonlySet<ModelTaskName> = new Set(['playground-complete', 'playground-sweep']);

export class ModelTaskUnavailableError extends Error {
  constructor(readonly task: ModelTaskName) {
    super(`this server does not run ${task} tasks`);
    this.name = 'ModelTaskUnavailableError';
  }
}

/** Only the person who asked for a task, or an admin, may cancel it. */
export class ModelTaskCancelForbiddenError extends Error {
  constructor() {
    super('only the person who asked for this task, or an admin, may cancel it');
    this.name = 'ModelTaskCancelForbiddenError';
  }
}

/**
 * The task was stopped without being cancelled: by a shutdown, after which
 * it runs again, or by its time limit, after which {@link ModelTaskService.recordTimedOut}
 * records what it spent.
 */
export class ModelTaskInterruptedError extends Error {
  constructor(readonly spent: { calls: number; spentUsd: number }) {
    super('the model task was interrupted before it ended');
    this.name = 'ModelTaskInterruptedError';
  }
}

/** How far a task got: the model calls it made and what they cost. */
export interface ModelTaskProgress {
  modelCalls: number;
  spentUsd: number;
}

/**
 * A model task as its job stands: its state, who asked for it, how far it
 * got, and once it ended its result or why it has none.
 */
export interface ModelTaskView {
  jobId: string;
  task: ModelTaskName;
  state: ExecutionState;
  /** The person who asked for it, who may cancel it, as may an admin. */
  startedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  progress: ModelTaskProgress;
  /** The result of a task that completed; null otherwise. */
  result: unknown;
  /** Why a task that failed has no result, as its route answers it; null otherwise. */
  failure: ModelTaskFailure | null;
  /** Why a task that failed or timed out ended, in words; null otherwise. */
  error: string | null;
}

const ModelTaskFailureSchema = z.strictObject({
  status: z.number().int().min(400).max(599),
  code: z.string().min(1),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** What a failed task's job keeps as its result: the failure its route answers with. */
const FailedResultSchema = z.strictObject({ failure: ModelTaskFailureSchema });

const StoredProgressSchema = z.object({
  executionId: z.string(),
  modelTask: z.strictObject({ kind: z.literal('model-call'), calls: z.number().int().min(0), spentUsd: z.number().min(0) }),
});

/** Wraps a progress event for the run-event journal; the journal files it under the job's id. */
export function modelTaskProgressData(jobId: string, event: ModelTaskProgressEvent): { executionId: string; modelTask: ModelTaskProgressEvent } {
  return { executionId: jobId, modelTask: event };
}

/** Checkpoint step a task's result is saved under, so a run after a shutdown returns it instead of spending again. */
const RESULT_STEP = 'model-task.result';

/**
 * Runs model tasks (a curation, a compile) as durable jobs: {@link start}
 * queues one and returns at once, the queue's worker runs it through
 * {@link runJob}, and its progress and result stay readable from any server
 * after the request that asked for it ended. Each model call is reported as
 * it ends, with what it cost; the spend itself is booked by the spend gate of
 * the task's model, as when the task ran inside the request.
 */
export class ModelTaskService {
  constructor(private readonly deps: ModelTaskDeps) {}

  /**
   * Queue `task` on `input`, asked of the organization by `actorId`.
   *
   * @throws ModelTaskUnavailableError when no runner serves the task.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   */
  start(organizationId: string, actorId: string | null, task: ModelTaskName, input: unknown): ModelTaskView {
    if (!this.deps.runners[task]) throw new ModelTaskUnavailableError(task);
    return this.viewOf(this.deps.jobs.submitModelTask({ organizationId, actorId, task, input }));
  }

  /** The newest task among `tasks` that `actorId` asked for, finished or not, or null. */
  latest(organizationId: string, actorId: string, tasks: readonly ModelTaskName[]): ModelTaskView | null {
    const job = this.deps.jobs.findLatestModelTaskOfActor(organizationId, actorId, tasks);
    return job ? this.viewOf(job) : null;
  }

  /**
   * One task of the organization, as `caller` may see it. A playground task
   * holds the caller's own prompt and answer, so only the member who asked for
   * it or an admin sees it; to anyone else it reads as missing.
   *
   * @throws NotFoundError when the organization has no such task, or the caller may not see it.
   */
  find(organizationId: string, jobId: string, caller: { userId: string; admin: boolean }): ModelTaskView {
    const job = this.jobOf(organizationId, jobId);
    if (PRIVATE_MODEL_TASKS.has(job.modelTask.task) && !caller.admin && job.actorId !== caller.userId) {
      throw new NotFoundError('model task', jobId);
    }
    return this.viewOf(job);
  }

  /**
   * Wait until the task ends, and return it as it then stands. Aborting
   * `signal` first cancels the task, so a caller that leaves stops its
   * spending.
   *
   * @throws ServerStoppingError when this server starts shutting down first.
   */
  async waitForEnd(organizationId: string, jobId: string, signal?: AbortSignal): Promise<ModelTaskView> {
    this.jobOf(organizationId, jobId);
    return this.viewOf(await this.deps.jobs.waitForEnd(organizationId, jobId, signal));
  }

  /**
   * Cancel a task that has not ended, cancelling its model call in flight. A
   * task already ended is returned as it is.
   *
   * @throws NotFoundError when the organization has no such task.
   * @throws ModelTaskCancelForbiddenError when the caller neither asked for the task nor is an admin.
   */
  cancel(organizationId: string, jobId: string, caller: { userId: string; admin: boolean }): ModelTaskView {
    const job = this.jobOf(organizationId, jobId);
    if (isTerminalExecutionState(job.state)) return this.viewOf(job);
    if (!caller.admin && job.actorId !== caller.userId) throw new ModelTaskCancelForbiddenError();
    return this.viewOf(this.deps.jobs.cancelJob(organizationId, jobId));
  }

  /**
   * Run one model-task job: the queue's worker calls this. A task that saved
   * its result before a shutdown returns it without running again. An
   * expected failure ends the job failed, keeping the failure its route
   * answers with. A task stopped other than by a cancel throws
   * {@link ModelTaskInterruptedError} with what it spent.
   */
  async runJob(job: ModelTaskJob, context: ExecutionWorkContext): Promise<unknown> {
    const saved = (await context.checkpoint.list(job.id)).find((entry) => entry.stepId === RESULT_STEP && entry.state === 'completed');
    if (saved) return JSON.parse(saved.output) as unknown;
    const runner = this.deps.runners[job.modelTask.task];
    if (!runner) throw new ExecutionWorkError(`this server does not run ${job.modelTask.task} tasks`);
    // A task run again after a shutdown counts on from what its first pass spent.
    const before = progressOf(this.deps.progress.read(job.organizationId, job.id));
    const spent = { calls: before.modelCalls, spentUsd: before.spentUsd };
    let result: unknown;
    try {
      result = await runner.run(job.organizationId, JSON.parse(job.inputJson), {
        signal: context.signal,
        onSpent: (costUsd) => {
          spent.calls += 1;
          spent.spentUsd += costUsd;
          this.deps.progress.publish(job.organizationId, job.id, { kind: 'model-call', ...spent });
        },
      });
    } catch (error) {
      if (context.signal.aborted && !this.isCancelled(job)) throw new ModelTaskInterruptedError({ ...spent });
      if (context.signal.aborted) throw error;
      const failure = runner.failureOf(error);
      if (failure) throw new ExecutionWorkError(failure.message, false, false, undefined, { failure });
      throw error;
    }
    // A task that finished as it was stopped keeps its result only once it is saved; the worker decides the job.
    await context.checkpoint.save({ executionId: job.id, stepId: RESULT_STEP, state: 'completed', output: JSON.stringify(result), metadata: { costUsd: spent.spentUsd } });
    return result;
  }

  /**
   * Record a task that ended timed out, with what it spent until then, as a
   * decision of the person who asked for it. The worker calls this inside the
   * transition that ends the job timed out, so it is recorded once.
   */
  recordTimedOut(job: ModelTaskJob, cause: unknown): void {
    const spent = cause instanceof ModelTaskInterruptedError ? cause.spent : null;
    if (job.actorId === null) {
      this.deps.logger?.warn({ jobId: job.id, task: job.modelTask.task }, 'a timed-out model task has no person to record it for');
      return;
    }
    this.deps.decisions.recordPerson(job.organizationId, job.actorId, {
      action: `model-task.${job.modelTask.task}.timed-out`,
      subjectKind: 'model-task',
      subjectId: job.id,
      reason: spent
        ? `the ${job.modelTask.task} task ran out of time after ${spent.calls} model call${spent.calls === 1 ? '' : 's'}, having spent $${spent.spentUsd.toFixed(4)}`
        : `the ${job.modelTask.task} task ran out of time; what it spent is not known`,
      evidence: { task: job.modelTask.task, ...(spent ? { modelCalls: spent.calls, costUsd: spent.spentUsd } : { costUsd: null }) },
      ...(spent ? { costUsd: spent.spentUsd } : {}),
    });
  }

  private isCancelled(job: ModelTaskJob): boolean {
    return this.deps.jobs.findJob(job.organizationId, job.id)?.state === 'cancelled';
  }

  private jobOf(organizationId: string, jobId: string): ModelTaskJob {
    const job = this.deps.jobs.findJob(organizationId, jobId);
    // Another organization's job, or another kind of job, reads as missing.
    if (!job || job.kind !== 'model-task') throw new NotFoundError('model task', jobId);
    return job;
  }

  private viewOf(job: ExecutionJob): ModelTaskView {
    if (job.kind !== 'model-task') throw new Error(`execution job ${job.id} is not a model task`);
    const stored = job.resultJson === null ? null : JSON.parse(job.resultJson) as unknown;
    const failed = job.state === 'failed' ? FailedResultSchema.safeParse(stored) : null;
    return {
      jobId: job.id,
      task: job.modelTask.task,
      state: job.state,
      startedBy: job.actorId,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      progress: progressOf(this.deps.progress.read(job.organizationId, job.id)),
      result: job.state === 'completed' ? stored : null,
      failure: failed?.success ? failed.data.failure : null,
      error: job.state === 'failed' || job.state === 'timed-out' ? job.error : null,
    };
  }
}

/** How far a task got, from its stored events: each reports the running totals, so the newest stands. */
function progressOf(stored: readonly unknown[]): ModelTaskProgress {
  let progress: ModelTaskProgress = { modelCalls: 0, spentUsd: 0 };
  for (const data of stored) {
    const parsed = StoredProgressSchema.safeParse(data);
    if (parsed.success) progress = { modelCalls: parsed.data.modelTask.calls, spentUsd: parsed.data.modelTask.spentUsd };
  }
  return progress;
}
