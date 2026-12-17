import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_EXECUTION_LEASE_MS, isTerminalExecutionState, NotFoundError, type Manifest } from '@promptsheon/shared';
import { guardrailPhases } from './specification-guardrails.js';
import type { AgentSpecificationRecord } from '../repos/agent-specification.js';
import type { AgentSpecificationJob, ArchitectJob, ArchitectJobRun, ExecutionAttempt, ExecutionJob, ExecutionJobKind, ExecutionJobRepo, ExecutionQueueMetrics, GoalEvolutionJob, GoalEvolutionRun, IntentOutcomeJob, IntentOutcomeJobRun, ManifestRun, ManifestRunJob, ModelTaskJob, ModelTaskName } from '../repos/execution-job.js';
import { DurableExecutionWorker, type ExecutionWorkerOptions } from './durable-execution-worker.js';
import { z } from 'zod';
import type { ExecutionCheckpointRepo } from '../repos/execution-checkpoint.js';
import { ExecutionTimeoutError } from '../agents/executor/executor.js';
import { ExecutionWorkError, type ExecutionWorkContext } from './durable-execution-worker.js';
import { ToolRegistry, type AgentPermissions, type CheckpointPort, type DelegationPolicy, type ToolAuthorizer } from './execution-ports.js';
import { DELEGATE_TOOL, DelegationBudget, delegateTool, type DelegatingRun } from './agent-delegation.js';
import type { EvidenceRecorder } from '../observability/evidence-sink.js';
import type { EvidenceRepo } from '../repos/evidence.js';
import { recordGaps, type AttemptOutcome } from './record-completeness.js';
import type { AgentMemoryService } from './agent-memory-service.js';
import type { TraceRepo } from '../repos/trace.js';
import { UserQuotaReservationError, type UserQuotaRepo, type UserQuotaReservation, type UserQuotaViolation } from '../repos/user-quota.js';

/**
 * Raised when a job would exceed the user's daily quota: when it is submitted, or when its
 * hold no longer fits by the time a worker starts it. Carries HTTP status 429 (code
 * `USER_QUOTA_EXCEEDED`) plus the exceeded limit and current use when they are known.
 */
export class UserQuotaExceededError extends Error {
  readonly statusCode = 429;
  /**
   * The exceeded limit and current use; null for a refusal read back from a job that ended
   * with it (see {@link quotaRefusalOf}), which keeps only its message.
   */
  readonly violation: UserQuotaViolation | null;

  constructor(violation: UserQuotaViolation | string) {
    super(typeof violation === 'string' ? violation : violation.message);
    this.name = 'UserQuotaExceededError';
    this.violation = typeof violation === 'string' ? null : violation;
  }

  get limit(): number | null { return this.violation?.limit ?? null; }
  get used(): number | null { return this.violation?.used ?? null; }
}

/**
 * How the error of a job that its starter's quota refused once a worker
 * started it begins: the job fails with `USER_QUOTA_EXCEEDED: <why>`, so a
 * background job says which refusal ended it and a waiting caller is
 * answered with the quota refusal (see {@link quotaRefusalOf}).
 */
export const USER_QUOTA_EXCEEDED_JOB_ERROR_PREFIX = 'USER_QUOTA_EXCEEDED: ';

/**
 * The quota refusal a job ended with, or null when it ended otherwise. A
 * caller waiting on the job throws it, so the refusal reaches HTTP as 429
 * `USER_QUOTA_EXCEEDED` rather than as a failed run.
 */
export function quotaRefusalOf(job: Pick<ExecutionJob, 'state' | 'error'>): UserQuotaExceededError | null {
  if (job.state !== 'failed' || !job.error?.startsWith(USER_QUOTA_EXCEEDED_JOB_ERROR_PREFIX)) return null;
  return new UserQuotaExceededError(job.error.slice(USER_QUOTA_EXCEEDED_JOB_ERROR_PREFIX.length));
}

/**
 * Raised to a caller waiting on a job when this server starts shutting down.
 * The job is not lost: a running attempt is handed back to the queue and
 * resumes on the next start. HTTP 503, so the caller retries or follows the job.
 */
export class ServerStoppingError extends Error {
  readonly statusCode = 503;

  constructor(readonly jobId: string) {
    super(`the server is shutting down; job ${jobId} resumes when it is back`);
    this.name = 'ServerStoppingError';
  }
}

/** Raised when a job that is not paused is asked to resume. HTTP 409. */
export class ExecutionNotPausedError extends Error {
  readonly statusCode = 409;

  constructor(id: string, state: string) {
    super(`execution ${id} is ${state}, not paused`);
    this.name = 'ExecutionNotPausedError';
  }
}

/** Raised when an agent specification is not visible from the workspace a job was submitted under. */
export class ExecutionWorkspaceScopeError extends Error {
  constructor(jobId: string, workspaceId: string) {
    super(`execution job ${jobId} is not in workspace ${workspaceId}`);
    this.name = 'ExecutionWorkspaceScopeError';
  }
}

interface ManifestStore {
  get(workspaceId: string, hash: string): Promise<AgentSpecificationRecord>;
}

interface ManifestRunner {
  execute(hash: string, manifest: Manifest, options: {
    executionId: string;
    inputs: Record<string, unknown>;
    organizationId?: string;
    workspaceId?: string;
    toolRegistry?: ToolRegistry;
    toolAuthorizer?: ToolAuthorizer;
    permissions?: AgentPermissions;
    traceRunId?: string;
    signal?: AbortSignal;
    checkpoints?: CheckpointPort;
    maxCostUsd?: number;
    memory?: readonly string[];
  }): Promise<unknown>;
}

/** How often a caller waiting on a manifest run reads its job: short enough to add little latency. */
const MANIFEST_RUN_POLL_MS = 100;

/** Runs one attempt of a manifest-run job; returns the run's trace or throws an {@link ExecutionWorkError}. */
export interface ManifestRunHandler {
  run(job: ManifestRunJob, context: ExecutionWorkContext): Promise<unknown>;
}

/** Runs a goal-evolution job; returns the evolution's result or throws an {@link ExecutionWorkError}. */
export interface GoalEvolutionHandler {
  run(job: GoalEvolutionJob, context: ExecutionWorkContext): Promise<unknown>;
}

/** Runs an architect job; returns the architect's report or throws an {@link ExecutionWorkError}. */
export interface ArchitectJobHandler {
  run(job: ArchitectJob, context: ExecutionWorkContext): Promise<unknown>;
  /** Records a run that ended timed out; see {@link ExecutionWorkHandler.timedOut}. */
  timedOut?(job: ArchitectJob, cause: unknown): void;
}

/** The exclusive key of an intent's architect runs: one may be unfinished at a time. */
export function architectExclusiveKey(intentId: string): string {
  return `architect:${intentId}`;
}

/** Runs an intent-outcome job; returns the outcome or throws an {@link ExecutionWorkError}. */
export interface IntentOutcomeJobHandler {
  run(job: IntentOutcomeJob, context: ExecutionWorkContext): Promise<unknown>;
  /** Records an outcome that ended timed out; see {@link ExecutionWorkHandler.timedOut}. */
  timedOut?(job: IntentOutcomeJob, cause: unknown): void;
}

/** The exclusive key of an intent's outcomes: one may be unfinished at a time. */
export function intentOutcomeExclusiveKey(intentId: string): string {
  return `intent-outcome:${intentId}`;
}

/** Runs a model-task job; returns the task's result or throws an {@link ExecutionWorkError}. */
export interface ModelTaskJobHandler {
  run(job: ModelTaskJob, context: ExecutionWorkContext): Promise<unknown>;
  /** Records a task that ended timed out; see {@link ExecutionWorkHandler.timedOut}. */
  timedOut?(job: ModelTaskJob, cause: unknown): void;
}

interface ExecutionAutoEvaluator {
  run(traceRunId: string): Promise<number>;
}

/**
 * Longest one attempt of a durable job may run before it ends timed out:
 * fifty minutes, the ten five-minute leases it was before leases shortened.
 */
const DEFAULT_MAX_EXECUTION_MS = 50 * 60_000;

/** Application boundary for durable execution submission and worker lifecycle. */
export class DurableExecutionService {
  private worker: DurableExecutionWorker | undefined;
  /** Set by {@link serveArchitectRuns}; until then the worker leaves architect jobs queued. */
  private architectRuns: ArchitectJobHandler | undefined;
  /** Set by {@link serveIntentOutcomes}; until then the worker leaves intent-outcome jobs queued. */
  private intentOutcomes: IntentOutcomeJobHandler | undefined;
  /** Set by {@link serveModelTasks}; until then the worker leaves model-task jobs queued. */
  private modelTasks: ModelTaskJobHandler | undefined;
  constructor(
    private readonly jobs: ExecutionJobRepo,
    private readonly manifests: ManifestStore,
    private readonly runner: ManifestRunner,
    private readonly checkpoints: ExecutionCheckpointRepo,
    private readonly tools?: ToolRegistry,
    private readonly toolAuthorizer?: ToolAuthorizer,
    private readonly evidence?: EvidenceRecorder,
    private readonly traces?: TraceRepo,
    private readonly quotas?: UserQuotaRepo,
    private readonly autoEvaluator?: ExecutionAutoEvaluator,
    private readonly autoEvalSampleRate = 0,
    private readonly random: () => number = Math.random,
    private readonly logger?: { warn(data: Record<string, unknown>, message: string): void },
    /** Reads an attempt's evidence back so a run with an incomplete record is caught. */
    private readonly evidenceReader?: Pick<EvidenceRepo, 'listByTrace'>,
    /** Keeps and recalls agent memory as each specification's memory policy asks; without it, no run has memory. */
    private readonly memory?: AgentMemoryService,
    /**
     * Decides an agent invoking another. Without it no agent is given the
     * delegate tool, whatever its specification allows.
     */
    private readonly delegationPolicy?: DelegationPolicy,
  ) {}

  enqueue(input: {
    organizationId: string;
    actorId?: string | null;
    workspaceId: string;
    agentHash: string;
    inputs: Record<string, unknown>;
    idempotencyKey: string;
    maxAttempts?: number;
  }): ExecutionJob {
    const inputJson = stableJson(input.inputs);
    const inputHash = createHash('sha256').update(inputJson, 'utf8').digest('hex');
    return this.jobs.enqueue({
      organizationId: input.organizationId,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      workspaceId: input.workspaceId,
      agentHash: input.agentHash,
      inputHash,
      inputJson,
      idempotencyKey: input.idempotencyKey,
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      ...this.quotaGate(input.organizationId, input.actorId, input.idempotencyKey),
    });
  }

  /**
   * Refuses a new job of `actorId` once it would take them past their daily
   * quota: checked before the insert (a resubmitted idempotency key is no
   * new job), and again inside the insert's transaction, so two concurrent
   * submissions cannot both pass. With `envelope`, the insert also holds it
   * against the person's tokens and cost (see {@link holdQuota}), so a
   * concurrent start is refused here rather than spending the same headroom.
   * A job without a person is not counted.
   *
   * @throws UserQuotaExceededError when the person is at their quota.
   */
  private quotaGate(
    organizationId: string,
    actorId: string | null | undefined,
    idempotencyKey: string,
    envelope?: QuotaEnvelope,
  ): { afterInsert?: (job: ExecutionJob) => void } {
    const quotas = this.quotas;
    if (!actorId || !quotas) return {};
    if (!this.jobs.findByIdempotency(organizationId, idempotencyKey)) {
      const violation = quotas.check(organizationId, actorId, { runs: 1 });
      if (violation) throw new UserQuotaExceededError(violation);
    }
    return {
      afterInsert: (job) => {
        const violation = quotas.check(job.organizationId, actorId, {});
        if (violation) throw new UserQuotaExceededError(violation);
        if (envelope) holdQuota(quotas, job, actorId, envelope);
      },
    };
  }

  /**
   * Queue a manifest run under `executionId`, which becomes the job's id, so
   * the run's events and checkpoints share one id across attempts.
   *
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   * @throws UserQuotaExceededError when the person who started it is at their daily quota.
   */
  submitManifestRun(input: {
    organizationId: string;
    executionId: string;
    manifestRun: ManifestRun;
    inputs: Record<string, unknown>;
    /** The person who started the run, who may cancel it, as may an admin. */
    actorId?: string | null;
    /** Work that must not run twice at once; see {@link ExecutionJobRepo.enqueue}. */
    exclusiveKey?: string;
  }): ManifestRunJob {
    const inputJson = stableJson(input.inputs);
    const idempotencyKey = `manifest-run:${input.executionId}`;
    const job = this.jobs.enqueue({
      id: input.executionId,
      organizationId: input.organizationId,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      ...(input.exclusiveKey === undefined ? {} : { exclusiveKey: input.exclusiveKey }),
      manifestRun: input.manifestRun,
      inputHash: createHash('sha256').update(inputJson, 'utf8').digest('hex'),
      inputJson,
      idempotencyKey,
      ...this.quotaGate(input.organizationId, input.actorId, idempotencyKey, manifestRunEnvelope(input.manifestRun)),
    });
    if (job.kind !== 'manifest-run') throw new Error(`execution job ${job.id} is not a manifest run`);
    return job;
  }

  /**
   * Queue an evolution of the organization's manifest. Only one evolution of
   * a manifest may be unfinished at a time, across every server process. It
   * runs once: an evolution interrupted by a crash fails, keeping the
   * progress it saved, rather than spending its budget again from the start.
   * Its `costBudget` is held against its starter's daily cost quota from
   * submission until it ends, as a run's cost ceiling is, so evolutions
   * started at once cannot together overspend the allowance.
   *
   * @throws ExclusiveJobConflictError when an evolution of the manifest is queued or running.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   * @throws UserQuotaExceededError when the person who started it is at their daily quota.
   */
  submitGoalEvolution(input: { organizationId: string; actorId?: string; goalEvolution: GoalEvolutionRun }): GoalEvolutionJob {
    const id = randomUUID();
    const idempotencyKey = `goal-evolution:${id}`;
    const job = this.jobs.enqueue({
      id,
      organizationId: input.organizationId,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      goalEvolution: input.goalEvolution,
      exclusiveKey: `goal-evolution:${input.goalEvolution.manifestHash}`,
      inputHash: createHash('sha256').update(stableJson(input.goalEvolution), 'utf8').digest('hex'),
      inputJson: '{}',
      idempotencyKey,
      maxAttempts: 1,
      ...this.quotaGate(input.organizationId, input.actorId, idempotencyKey, goalEvolutionEnvelope(input.goalEvolution)),
    });
    if (job.kind !== 'goal-evolution') throw new Error(`execution job ${job.id} is not a goal evolution`);
    return job;
  }

  /**
   * Queue an architect run of the organization's intent, started by
   * `actorId`. Only one run of an intent may be unfinished at a time, across
   * every server process. It runs once: a run a crash interrupts fails rather
   * than spending again; a run a shutdown interrupts goes back to the queue
   * and resumes from the cases it saved.
   *
   * @throws ExclusiveJobConflictError when an architect run of the intent is queued or running.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   */
  submitArchitect(input: { organizationId: string; actorId: string; architect: ArchitectJobRun }): ArchitectJob {
    const id = randomUUID();
    const job = this.jobs.enqueue({
      id,
      organizationId: input.organizationId,
      actorId: input.actorId,
      architect: input.architect,
      exclusiveKey: architectExclusiveKey(input.architect.intentId),
      inputHash: createHash('sha256').update(stableJson(input.architect), 'utf8').digest('hex'),
      inputJson: '{}',
      idempotencyKey: `architect:${id}`,
      maxAttempts: 1,
    });
    if (job.kind !== 'architect') throw new Error(`execution job ${job.id} is not an architect run`);
    return job;
  }

  /**
   * Queue one outcome of the organization's intent on `inputs`, asked for by
   * `actorId`. Only one outcome of an intent may be unfinished at a time,
   * across every server process. It runs once: an outcome a crash interrupts
   * fails rather than spending again; one a shutdown interrupts goes back to
   * the queue and continues from the attempts it saved.
   *
   * @throws ExclusiveJobConflictError when an outcome of the intent is queued or running.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   */
  submitIntentOutcome(input: { organizationId: string; actorId: string; intentOutcome: IntentOutcomeJobRun; inputs: Record<string, unknown> }): IntentOutcomeJob {
    const id = randomUUID();
    const job = this.jobs.enqueue({
      id,
      organizationId: input.organizationId,
      actorId: input.actorId,
      intentOutcome: input.intentOutcome,
      exclusiveKey: intentOutcomeExclusiveKey(input.intentOutcome.intentId),
      inputHash: createHash('sha256').update(stableJson({ intentOutcome: input.intentOutcome, inputs: input.inputs }), 'utf8').digest('hex'),
      inputJson: JSON.stringify(input.inputs),
      idempotencyKey: `intent-outcome:${id}`,
      maxAttempts: 1,
    });
    if (job.kind !== 'intent-outcome') throw new Error(`execution job ${job.id} is not an intent outcome`);
    return job;
  }

  /**
   * Queue one model task asked of the organization by `actorId` on `input`.
   * It runs once: a task a crash interrupts fails rather than spending
   * again; one a shutdown interrupts goes back to the queue and runs again,
   * unless it had already saved its result.
   *
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   */
  submitModelTask(input: { organizationId: string; actorId: string | null; task: ModelTaskName; input: unknown }): ModelTaskJob {
    const id = randomUUID();
    const inputJson = stableJson(input.input);
    const job = this.jobs.enqueue({
      id,
      organizationId: input.organizationId,
      actorId: input.actorId,
      modelTask: { task: input.task },
      inputHash: createHash('sha256').update(inputJson, 'utf8').digest('hex'),
      inputJson,
      idempotencyKey: `model-task:${id}`,
      maxAttempts: 1,
    });
    if (job.kind !== 'model-task') throw new Error(`execution job ${job.id} is not a model task`);
    return job;
  }

  /** The newest manifest run of `manifestHash` that `actorId` started, not counting replays, or null. */
  findLatestManifestRunOfActor(organizationId: string, actorId: string, manifestHash: string): ManifestRunJob | null {
    return this.jobs.findLatestManifestRunOfActor(organizationId, actorId, manifestHash);
  }

  /** The newest model task among `tasks` that `actorId` asked for, or null. */
  findLatestModelTaskOfActor(organizationId: string, actorId: string, tasks: readonly ModelTaskName[]): ModelTaskJob | null {
    return this.jobs.findLatestModelTaskOfActor(organizationId, actorId, tasks);
  }

  /** The organization's newest job that held `exclusiveKey`, in any state, or null. */
  findLatestByExclusiveKey(organizationId: string, exclusiveKey: string): ExecutionJob | null {
    return this.jobs.findLatestByExclusiveKey(organizationId, exclusiveKey);
  }

  /**
   * Cancel the organization's job of any kind: a queued or paused job never
   * runs, and a running one is stopped here or, when another process runs
   * it, within its next ownership check. A job already ended is returned as
   * it is. `cancelledBy`, when given, is kept as who cancelled it.
   *
   * @throws NotFoundError when the organization has no such job.
   */
  cancelJob(organizationId: string, id: string, cancelledBy?: string): ExecutionJob {
    return this.worker ? this.worker.cancel(organizationId, id, cancelledBy) : this.jobs.cancel(organizationId, id, cancelledBy);
  }

  /** Who cancelled the organization's job, when the cancel said; null otherwise. */
  cancelledBy(organizationId: string, id: string): string | null {
    return this.jobs.cancelledBy(organizationId, id);
  }

  /**
   * Run architect jobs through `handler`. Until it is given, the worker
   * leaves them queued, so one queued before a restart waits for the
   * architect instead of failing.
   */
  serveArchitectRuns(handler: ArchitectJobHandler): void {
    this.architectRuns = handler;
  }

  /**
   * Run intent-outcome jobs through `handler`. Until it is given, the worker
   * leaves them queued, so one queued before a restart waits for the Steward
   * instead of failing.
   */
  serveIntentOutcomes(handler: IntentOutcomeJobHandler): void {
    this.intentOutcomes = handler;
  }

  /**
   * Run model-task jobs through `handler`. Until it is given, the worker
   * leaves them queued, so one queued before a restart waits for its task
   * instead of failing.
   */
  serveModelTasks(handler: ModelTaskJobHandler): void {
    this.modelTasks = handler;
  }

  /** The organization's job, or null when it has none with this id. */
  findJob(organizationId: string, id: string): ExecutionJob | null {
    try {
      return this.jobs.get(organizationId, id);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  /**
   * Wait until the organization's job reaches a final state or is paused for
   * a person, reading it every `pollMs` so a job run by another process is
   * seen too. When
   * `signal` aborts first the job is cancelled, and the job as it then
   * stands is returned.
   *
   * @throws ServerStoppingError once this server's worker is stopping: a
   *   waiting caller would otherwise hold the shutdown open until the job
   *   ends, which a job handed back to the queue never does in this process.
   */
  async waitForEnd(organizationId: string, id: string, signal?: AbortSignal, pollMs = MANIFEST_RUN_POLL_MS): Promise<ExecutionJob> {
    for (;;) {
      const job = this.jobs.get(organizationId, id);
      if (isTerminalExecutionState(job.state) || job.state === 'paused') return job;
      if (this.worker?.isStopping) throw new ServerStoppingError(id);
      if (signal?.aborted) {
        try {
          return this.worker ? this.worker.cancel(organizationId, id) : this.jobs.cancel(organizationId, id);
        } catch {
          // The job changed state between the read and the cancel; return it as it now stands.
          return this.jobs.get(organizationId, id);
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, pollMs);
        signal?.addEventListener('abort', done, { once: true });
        function done(): void {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        }
      });
    }
  }

  get(organizationId: string, workspaceId: string, id: string): ExecutionJob {
    const job = this.jobs.get(organizationId, id);
    if (job.workspaceId !== workspaceId) throw new ExecutionWorkspaceScopeError(id, workspaceId);
    return job;
  }

  /** The attempts of a job in `workspaceId`, oldest first. */
  attempts(organizationId: string, workspaceId: string, id: string): ExecutionAttempt[] {
    this.get(organizationId, workspaceId, id);
    return this.jobs.listAttempts(organizationId, id);
  }

  metrics(organizationId: string): ExecutionQueueMetrics {
    return this.jobs.metrics(organizationId);
  }

  /**
   * Puts a job a watchdog paused back in the queue; it continues from its
   * checkpoints. A job that is not paused is a 409.
   */
  resume(organizationId: string, workspaceId: string, id: string): ExecutionJob {
    this.get(organizationId, workspaceId, id);
    return this.decidePaused(organizationId, id, 'resume');
  }

  /** The organization's paused jobs, most recently paused first. */
  listPaused(organizationId: string, limit: number): Array<{ job: ExecutionJob; pausedAt: string | null }> {
    return this.jobs.listPausedInOrg(organizationId, limit);
  }

  /**
   * Settles a paused job of any kind: `resume` queues it to continue from its
   * checkpoints, `cancel` ends it. A job that is not paused is a 409.
   */
  decidePaused(organizationId: string, id: string, decision: 'resume' | 'cancel'): ExecutionJob {
    const job = this.jobs.get(organizationId, id);
    if (job.state !== 'paused') throw new ExecutionNotPausedError(id, job.state);
    if (decision === 'resume') {
      try {
        return this.jobs.resume(organizationId, id);
      } catch (error) {
        // Another decision settled the job between the read and the resume.
        const now = this.jobs.get(organizationId, id);
        if (now.state !== 'paused') throw new ExecutionNotPausedError(id, now.state);
        throw error;
      }
    }
    return this.cancelJob(organizationId, id);
  }

  /**
   * Cancel the organization's job in `workspaceId`, keeping `cancelledBy` as
   * who cancelled it; see {@link cancelJob}.
   *
   * @throws ExecutionWorkspaceScopeError when the job belongs to another workspace.
   */
  cancel(organizationId: string, workspaceId: string, id: string, cancelledBy: string): ExecutionJob {
    const job = this.jobs.get(organizationId, id);
    if (job.workspaceId !== workspaceId) throw new ExecutionWorkspaceScopeError(id, workspaceId);
    return this.cancelJob(organizationId, id, cancelledBy);
  }

  /**
   * Build the worker that runs this service's queue. Agent-specification jobs
   * run here; manifest-run jobs run through `options.manifestRuns` and
   * goal-evolution jobs through `options.goalEvolutions`, and a job whose
   * handler is missing fails. Architect jobs run through the handler given
   * to {@link serveArchitectRuns}, and intent-outcome jobs through the one
   * given to {@link serveIntentOutcomes}, and model-task jobs through the one
   * given to {@link serveModelTasks}; each waits in the queue until its
   * handler is given, and its handler records it when it ends timed out.
   */
  createWorker(options: Partial<ExecutionWorkerOptions> & {
    manifestRuns?: ManifestRunHandler;
    goalEvolutions?: GoalEvolutionHandler;
  } = {}): DurableExecutionWorker {
    const { manifestRuns, goalEvolutions } = options;
    this.worker = new DurableExecutionWorker(this.jobs, {
      run: async (job, context) => {
        switch (job.kind) {
          case 'agent-specification':
            return this.runSpecification(job, context);
          case 'manifest-run':
            if (!manifestRuns) throw new ExecutionWorkError('this worker does not run manifests');
            return this.runHoldingQuota(job, manifestRunEnvelope(job.manifestRun), (held) => manifestRuns.run(withHeldCost(job, held), context));
          case 'goal-evolution':
            if (!goalEvolutions) throw new ExecutionWorkError('this worker does not run goal evolutions');
            return this.runHoldingQuota(job, goalEvolutionEnvelope(job.goalEvolution), () => goalEvolutions.run(job, context));
          case 'architect':
            if (!this.architectRuns) throw new ExecutionWorkError('this worker does not run the architect');
            return this.architectRuns.run(job, context);
          case 'intent-outcome':
            if (!this.intentOutcomes) throw new ExecutionWorkError('this worker does not deliver intent outcomes');
            return this.intentOutcomes.run(job, context);
          case 'model-task':
            if (!this.modelTasks) throw new ExecutionWorkError('this worker does not run model tasks');
            return this.modelTasks.run(job, context);
        }
      },
      unavailableKinds: () => {
        const kinds: ExecutionJobKind[] = [];
        if (!this.architectRuns) kinds.push('architect');
        if (!this.intentOutcomes) kinds.push('intent-outcome');
        if (!this.modelTasks) kinds.push('model-task');
        return kinds;
      },
      timedOut: (job, cause) => {
        if (job.kind === 'architect') this.architectRuns?.timedOut?.(job, cause);
        else if (job.kind === 'intent-outcome') this.intentOutcomes?.timedOut?.(job, cause);
        else if (job.kind === 'model-task') this.modelTasks?.timedOut?.(job, cause);
      },
    }, {
      workerId: options.workerId ?? `worker-${randomUUID()}`,
      maxConcurrency: options.maxConcurrency ?? 4,
      pollMs: options.pollMs ?? 100,
      leaseMs: options.leaseMs ?? DEFAULT_EXECUTION_LEASE_MS,
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      maxConcurrencyPerOrganization: options.maxConcurrencyPerOrganization ?? 2,
      // The time limit stands on its own: shortening the lease must not shorten what a run may take.
      maxExecutionMs: options.maxExecutionMs ?? DEFAULT_MAX_EXECUTION_MS,
      ...(options.random === undefined ? {} : { random: options.random }),
      ...(this.logger === undefined ? {} : { logger: this.logger }),
    }, this.checkpoints);
    return this.worker;
  }

  /**
   * Runs one attempt of a manifest run or goal evolution holding its envelope
   * against its starter's daily quota, as an agent-specification job holds
   * its own: the hold is taken afresh at the start of every attempt (its
   * usage now counts what earlier attempts settled on their traces), `run`
   * is told what it holds so a manifest run caps its model spend at that
   * cost, and the hold is released once the attempt ends however it ends
   * (completed, failed, cancelled, out of time, paused or its lease lost),
   * after its trace settled what it spent: what it spent stays counted and
   * the rest of the hold is free again. A hold left by a process that died
   * is not counted once the job is no longer queued or running, and the
   * job's next attempt replaces it.
   *
   * @throws ExecutionWorkError starting with {@link USER_QUOTA_EXCEEDED_JOB_ERROR_PREFIX}
   *   when the envelope no longer fits: the job fails, without running and without a retry.
   */
  private async runHoldingQuota(job: ExecutionJob, envelope: QuotaEnvelope, run: (held: UserQuotaReservation | null) => Promise<unknown>): Promise<unknown> {
    const quotas = this.quotas;
    const actorId = job.actorId;
    if (!actorId || !quotas) return run(null);
    let held: UserQuotaReservation | null;
    try {
      held = holdQuota(quotas, job, actorId, envelope);
    } catch (error) {
      // The hold taken when it was queued is left from the refused attempt; the job ends here, so it is released too.
      this.releaseHold(quotas, job);
      if (error instanceof UserQuotaExceededError) throw new ExecutionWorkError(`${USER_QUOTA_EXCEEDED_JOB_ERROR_PREFIX}${error.message}`);
      throw error;
    }
    try {
      return await run(held);
    } finally {
      this.releaseHold(quotas, job);
    }
  }

  /** Releases `job`'s hold; one that cannot be is logged, since it stops counting once the job leaves the queue. */
  private releaseHold(quotas: UserQuotaRepo, job: ExecutionJob): void {
    try {
      quotas.releaseForJob(job.id);
    } catch (error) {
      this.logger?.warn({ err: error, jobId: job.id }, 'a job\'s quota hold could not be released');
    }
  }

  private async runSpecification(job: AgentSpecificationJob, context: ExecutionWorkContext): Promise<unknown> {
    const trace = this.traces?.startRun({
      organizationId: job.organizationId,
      actorId: job.actorId,
      name: `execution:${job.id}`,
      attributes: { executionId: job.id, agentHash: job.agentHash, workspaceId: job.workspaceId },
    });
    const traceRunId = trace?.id;
    let quotaReserved = false;
    let spent: { tokens: number; costUsd: number } | undefined;
    let returned: unknown;
    this.recordEvidence({
      eventType: 'execution.started',
      job,
      payload: { inputHash: job.inputHash, attempt: job.attempts },
      traceRunId,
    });
    try {
      const record = await this.manifests.get(job.workspaceId, job.agentHash);
      const inputs = z.record(z.string(), z.unknown()).parse(JSON.parse(job.inputJson));
      const estimatedInputTokens = Math.ceil(job.inputJson.length / 4);
      if (estimatedInputTokens > record.specification.resourceBudget.maxInputTokens) {
        throw new ExecutionWorkError('input token budget exhausted');
      }
      if (job.actorId && this.quotas) {
        try {
          this.quotas.reserveForJob({
            organizationId: job.organizationId,
            userId: job.actorId,
            executionJobId: job.id,
            tokens: estimatedInputTokens + record.specification.resourceBudget.maxOutputTokens,
            costMicros: Math.ceil(record.specification.resourceBudget.maxCostUsd * 1_000_000),
          });
        } catch (error) {
          if (error instanceof UserQuotaReservationError) throw new ExecutionWorkError(`${USER_QUOTA_EXCEEDED_JOB_ERROR_PREFIX}${error.message}`);
          throw error;
        }
        quotaReserved = true;
      }
      const manifest = toManifest(record);
      const { permissions, capabilities } = record.specification;
      const memoryOwner = this.memory?.ownerOf(record.specification, {
        organizationId: job.organizationId, workspaceId: job.workspaceId, agentHash: job.agentHash, actorId: job.actorId ?? null,
      });
      const recalled = memoryOwner ? this.memory!.recall(memoryOwner) : [];
      // Delegated runs share the budget of the agent the job runs, and their spend counts as its spend.
      const delegated = new DelegationBudget(record.specification.resourceBudget.maxCostUsd);
      const delegates = capabilities.delegation && this.delegationPolicy !== undefined;
      const run: DelegatingRun = {
        organizationId: job.organizationId,
        workspaceId: job.workspaceId,
        executionId: job.id,
        agentHash: job.agentHash,
        permissions: {
          tools: delegates ? [...permissions.allowedTools, DELEGATE_TOOL] : permissions.allowedTools,
          network: permissions.network,
          filesystem: permissions.filesystem,
          secrets: permissions.secrets,
          delegation: capabilities.delegation,
        },
        depth: 0,
        budget: delegated,
      };
      const toolRegistry = delegates ? this.registryFor(run) : this.tools;
      const result = await this.runner.execute(job.agentHash, manifest, {
        executionId: job.id,
        inputs,
        organizationId: job.organizationId,
        workspaceId: job.workspaceId,
        ...(traceRunId ? { traceRunId } : {}),
        ...(toolRegistry ? { toolRegistry } : {}),
        // The tool policy decides each call against the published specification's permissions.
        permissions: run.permissions,
        ...(this.toolAuthorizer ? { toolAuthorizer: this.toolAuthorizer } : {}),
        signal: context.signal,
        checkpoints: context.checkpoint,
        // Enforced before every model call, so a run stops at its budget instead of failing after it.
        maxCostUsd: record.specification.resourceBudget.maxCostUsd,
        ...(recalled.length > 0 ? { memory: recalled } : {}),
      });
      returned = result;
      const own = executionTotals(result);
      const totals = { ...own, totalTokens: own.totalTokens + delegated.spent.tokens, costUsd: own.costUsd + delegated.spent.costUsd };
      // Spend of a run that then fails is still spend: it must reach the trace (and so the user quota).
      spent = { tokens: totals.totalTokens, costUsd: totals.costUsd };
      assertRunSucceeded(result);
      if (totals.totalTokens > record.specification.resourceBudget.maxInputTokens + record.specification.resourceBudget.maxOutputTokens) {
        throw new ExecutionWorkError('token budget exhausted');
      }
      if (totals.costUsd > record.specification.resourceBudget.maxCostUsd) {
        throw new ExecutionWorkError('cost budget exhausted');
      }
      if (job.actorId && this.quotas) {
        const violation = this.quotas.check(job.organizationId, job.actorId, {
          tokens: totals.totalTokens,
          costMicros: Math.ceil(totals.costUsd * 1_000_000),
        });
        if (violation) throw new ExecutionWorkError(violation.message);
      }
      this.recordEvidence({
        eventType: 'execution.completed',
        job,
        payload: totals,
        traceRunId,
      });
      this.recordEvidence({
        eventType: 'resource.consumed',
        job,
        payload: totals,
        traceRunId,
      });
      // The queue-backed sink is intentionally asynchronous during the
      // execution, but the terminal job state must not become visible
      // before its evidence is durable. Otherwise clients can observe a
      // completed job with only a partial evidence timeline.
      await this.evidence?.flush();
      // A run whose record has gaps is quarantined: its output is withheld and the job fails.
      const gaps = this.recordGapsOf('completed', result, job, traceRunId);
      if (gaps.length > 0) throw new RecordIncompleteError(gaps);
      // Only a gap-free completed run reaches memory.
      if (memoryOwner) {
        const written = this.memory!.remember(memoryOwner, job.id, result, record.specification.memoryPolicy.retentionSeconds);
        this.recordEvidence({ eventType: 'memory.written', job, payload: { scope: memoryOwner.scope, ...written }, traceRunId });
        if (!written.stored && written.reason === 'secret') {
          this.recordEvidence({ eventType: 'secret.leaked', job, payload: { where: 'agent-memory' }, traceRunId });
        }
        await this.evidence?.flush();
      }
      if (traceRunId) this.traces?.finalize(traceRunId, 'success', { tokens: totals.totalTokens, costUsd: totals.costUsd });
      this.scheduleAutoEval(traceRunId);
      if (quotaReserved) this.quotas?.releaseForJob(job.id);
      return result;
    } catch (error) {
      const failedOutcome = context.signal.aborted ? 'cancelled' : 'failed';
      this.recordEvidence({
        eventType: context.signal.aborted ? 'execution.cancelled' : 'execution.failed',
        job,
        payload: { error: error instanceof Error ? error.message : String(error) },
        traceRunId,
      });
      this.recordEvidence({
        eventType: 'error.observed',
        job,
        payload: { error: error instanceof Error ? error.name : 'unknown' },
        traceRunId,
      });
      await this.evidence?.flush();
      // A quarantined run was already checked; any other failed run that returned a trace is checked now.
      if (!(error instanceof RecordIncompleteError) && returned !== undefined) this.recordGapsOf(failedOutcome, returned, job, traceRunId);
      if (traceRunId) this.traces?.finalize(traceRunId, 'error', spent);
      this.scheduleAutoEval(traceRunId);
      if (quotaReserved) this.quotas?.releaseForJob(job.id);
      if (error instanceof ExecutionTimeoutError) throw new ExecutionWorkError(error.message, false, true);
      throw error;
    }
  }

  /** The tools of `run`: every registered tool, and the delegate tool bound to `run` when it may delegate. */
  private registryFor(run: DelegatingRun): ToolRegistry {
    const registry = new ToolRegistry();
    for (const tool of this.tools?.list() ?? []) registry.register(tool);
    if (run.permissions.delegation && this.delegationPolicy) {
      registry.register(delegateTool(run, {
        load: (workspaceId, hash) => this.manifests.get(workspaceId, hash),
        policy: this.delegationPolicy,
        run: (record, child, inputs, maxCostUsd, signal) => this.runner.execute(record.hash, toManifest(record), {
          executionId: child.executionId,
          inputs,
          organizationId: child.organizationId,
          workspaceId: child.workspaceId,
          toolRegistry: this.registryFor(child),
          permissions: child.permissions,
          ...(this.toolAuthorizer ? { toolAuthorizer: this.toolAuthorizer } : {}),
          signal,
          maxCostUsd,
        }),
      }));
    }
    return registry;
  }

  private scheduleAutoEval(traceRunId: string | undefined): void {
    if (!traceRunId || !this.autoEvaluator || this.autoEvalSampleRate <= 0 || this.random() >= this.autoEvalSampleRate) return;
    // Auto-eval is best effort and must not fail the job, but a silent failure
    // would starve the self-evolve regression monitor of judge scores.
    void this.autoEvaluator.run(traceRunId).catch((error: unknown) => {
      this.logger?.warn({ err: error, traceRunId }, 'auto-evaluation of a durable execution failed');
    });
  }

  /**
   * Checks the attempt's evidence against what the executor reported doing.
   * Gaps are recorded as an `error.observed` event (kind `record.incomplete`)
   * and returned; without a reader or a trace there is nothing to check.
   */
  private recordGapsOf(outcome: AttemptOutcome, result: unknown, job: ExecutionJob, traceRunId: string | undefined): string[] {
    if (!this.evidenceReader || !this.evidence || !traceRunId) return [];
    const parsed = ExecutedNodesSchema.safeParse(result);
    const nodes = parsed.success
      ? Object.values(parsed.data.nodeResults).map((node) => ({ nodeId: node.nodeId, totalTokens: node.totalTokens, toolCalls: node.toolCalls?.map((call) => call.tool) }))
      : [];
    const events = this.evidenceReader.listByTrace(job.organizationId, traceRunId, job.workspaceId ?? undefined);
    const gaps = [...(parsed.success ? [] : ['the executor result could not be read']), ...recordGaps(outcome, nodes, events)];
    if (gaps.length > 0) {
      this.logger?.warn({ jobId: job.id, gaps }, 'run evidence record is incomplete');
      this.recordEvidence({ eventType: 'error.observed', job, payload: { kind: 'record.incomplete', gaps }, traceRunId });
    }
    return gaps;
  }

  private recordEvidence(input: {
    eventType: 'execution.started' | 'execution.completed' | 'execution.failed' | 'execution.cancelled' | 'permission.decided' | 'resource.consumed' | 'memory.written' | 'secret.leaked' | 'error.observed';
    job: ExecutionJob;
    payload: unknown;
    traceRunId?: string;
  }): void {
    if (!this.evidence) return;
    try {
      this.evidence.record({
        eventType: input.eventType,
        organizationId: input.job.organizationId,
        workspaceId: input.job.workspaceId,
        correlationId: input.job.id,
        ...(input.traceRunId ? { traceId: input.traceRunId } : {}),
        executionId: input.job.id,
        agentHash: input.job.agentHash,
        payload: input.payload,
      });
    } catch {
      // Evidence is non-critical telemetry. Execution state remains authoritative.
    }
  }
}

/** The node results the completeness rules read from an executor trace. */
const ExecutedNodesSchema = z.object({
  nodeResults: z.record(z.string(), z.object({
    nodeId: z.string(),
    totalTokens: z.number(),
    toolCalls: z.array(z.object({ tool: z.string() })).optional(),
  })),
});

/** A run whose evidence record has gaps: it is failed, not retried, and its output withheld. */
export class RecordIncompleteError extends ExecutionWorkError {
  constructor(readonly gaps: readonly string[]) {
    super(`run record incomplete: ${gaps.join('; ')}`);
    this.name = 'RecordIncompleteError';
  }
}

/** Tokens and cost (micro-dollars) a job holds against its person's quota; null for a dimension it declares no ceiling for. */
interface QuotaEnvelope {
  tokens: number | null;
  costMicros: number | null;
}

/**
 * What a manifest run holds against its starter's quota: its own cost
 * ceiling when it was given one. A manifest declares no ceiling on a run's
 * tokens, and most runs none on their cost, so on those dimensions a run
 * holds its starter's per-run cap (see `UserQuotaRepo.reserveForJob`).
 */
function manifestRunEnvelope(run: ManifestRun): QuotaEnvelope {
  return { tokens: null, costMicros: run.maxCostUsd === undefined ? null : Math.ceil(run.maxCostUsd * 1_000_000) };
}

/**
 * What a goal evolution holds against its starter's quota: its whole cost
 * budget, which its cost meter never lets it exceed. It declares no ceiling
 * on tokens, so on that dimension it holds the per-run cap.
 */
function goalEvolutionEnvelope(run: GoalEvolutionRun): QuotaEnvelope {
  return { tokens: null, costMicros: Math.ceil(run.costBudget * 1_000_000) };
}

/**
 * Holds `envelope` for `job` against `actorId`'s daily quota.
 *
 * @throws UserQuotaExceededError when it does not fit beside what the person settled and holds.
 */
function holdQuota(quotas: UserQuotaRepo, job: ExecutionJob, actorId: string, envelope: QuotaEnvelope): UserQuotaReservation | null {
  try {
    return quotas.reserveForJob({ organizationId: job.organizationId, userId: actorId, executionJobId: job.id, ...envelope });
  } catch (error) {
    if (error instanceof UserQuotaReservationError) throw new UserQuotaExceededError(error.violation);
    throw error;
  }
}

/** The run capped at the cost it holds, when its starter's policy limits cost; otherwise as it was queued. */
function withHeldCost(job: ManifestRunJob, held: UserQuotaReservation | null): ManifestRunJob {
  if (!held || held.costMicros === null) return job;
  const heldUsd = held.costMicros / 1_000_000;
  const maxCostUsd = Math.min(job.manifestRun.maxCostUsd ?? heldUsd, heldUsd);
  return { ...job, manifestRun: { ...job.manifestRun, maxCostUsd } };
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

const finiteNumber = z.number().catch(0);

/** The fields of an executor trace the job lifecycle depends on; malformed fields read as absent. */
const RunOutcomeSchema = z.object({
  status: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  retryable: z.boolean().catch(false),
  retryAfterMs: z.number().nonnegative().optional().catch(undefined),
  timedOut: z.boolean().catch(false),
  totalTokens: finiteNumber,
  totalCost: finiteNumber,
  totalLatencyMs: finiteNumber,
});

function readRunOutcome(value: unknown): z.infer<typeof RunOutcomeSchema> {
  const parsed = RunOutcomeSchema.safeParse(value);
  return parsed.success ? parsed.data : RunOutcomeSchema.parse({});
}

function executionTotals(value: unknown): { totalTokens: number; costUsd: number; totalLatencyMs: number } {
  const outcome = readRunOutcome(value);
  return { totalTokens: outcome.totalTokens, costUsd: outcome.totalCost, totalLatencyMs: outcome.totalLatencyMs };
}

/**
 * Failure of a run the executor returned instead of throwing. The executor
 * reports node failures, blocks and cancellation on the trace, so the job
 * state must mirror them rather than assume a returned trace succeeded.
 */
function assertRunSucceeded(result: unknown): void {
  const outcome = readRunOutcome(result);
  if (outcome.status !== 'failed' && outcome.status !== 'cancelled') return;
  const message = outcome.error ?? `execution ${outcome.status}`;
  if (outcome.status === 'cancelled') throw new ExecutionWorkError(message);
  throw new ExecutionWorkError(message, outcome.retryable, outcome.timedOut, outcome.retryAfterMs);
}

function toManifest(record: AgentSpecificationRecord): Manifest {
  const specification = record.specification;
  const guardrails = guardrailPhases(specification.guardrails);
  const leaf: Manifest = {
    id: `${record.hash}:leaf`,
    version: 1,
    prompt: {
      systemPrompt: [specification.prompt.system, specification.prompt.developer].filter(Boolean).join('\n\n'),
      userTemplate: specification.prompt.template,
    },
    model: {
      provider: specification.modelPolicy.provider,
      modelId: specification.modelPolicy.model,
      temperature: specification.modelPolicy.temperature,
      maxTokens: specification.modelPolicy.maxOutputTokens,
      topP: specification.modelPolicy.topP,
    },
    runtime: {
      timeoutMs: specification.executionPolicy.timeoutMs,
      nodeTimeoutMs: specification.executionPolicy.timeoutMs,
      totalTimeoutMs: specification.resourceBudget.maxWallTimeMs,
      maxRetries: Math.max(0, specification.executionPolicy.maxAttempts - 1),
      canaryPercent: 0,
      concurrencyLimit: specification.executionPolicy.concurrency,
    },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: specification.contextPolicy.required },
    memory: {
      enabled: specification.memoryPolicy.mode !== 'none',
      type: specification.memoryPolicy.mode === 'persistent' ? 'persistent' : specification.memoryPolicy.mode === 'session' ? 'session' : 'stateless',
      retentionSec: specification.memoryPolicy.retentionSeconds || undefined,
    },
    guardrails,
    tools: specification.capabilities.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, config: {} })),
    mcpServers: [],
    evaluation: { datasets: specification.evaluationPolicy.suites, scorers: [], passThreshold: specification.evaluationPolicy.requiredScore },
    nodes: [],
    edges: [],
    metadata: { agentHash: record.hash, workspaceId: record.workspaceId, allowedTools: specification.permissions.allowedTools },
    createdAt: record.createdAt,
    updatedAt: record.createdAt,
  };
  return {
    ...leaf,
    nodes: [{
      id: 'root', name: specification.role, description: specification.objective, goal: specification.objective,
      manifest: leaf, dependsOn: [], preGuardrails: leaf.guardrails.pre, postGuardrails: leaf.guardrails.post,
      observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
      hooks: {}, retry: { kind: 'exponential', maxAttempts: specification.executionPolicy.maxAttempts, baseDelayMs: 100, maxDelayMs: 10_000 },
      conversationManager: { kind: 'sliding-window', windowSize: 20 }, state: { enabled: false, type: 'stateless' }, limits: { inputTokens: specification.resourceBudget.maxInputTokens, outputTokens: specification.resourceBudget.maxOutputTokens, totalTokens: specification.resourceBudget.maxInputTokens + specification.resourceBudget.maxOutputTokens },
    }],
  };
}
