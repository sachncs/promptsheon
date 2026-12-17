import { z } from 'zod';
import { isTerminalExecutionState, type ExecutionState, type IntentSpec } from '@promptsheon/shared';
import type { ExecuteOptions } from '../agents/executor/executor.js';
import { ExclusiveJobConflictError, type ExecutionJob, type IntentOutcomeJob, type IntentOutcomeJobRun, type RunSpend } from '../repos/execution-job.js';
import type { IntentBuild } from '../repos/intent.js';
import type { AutonomyGovernor } from './autonomy-governor.js';
import { intentOutcomeExclusiveKey } from './durable-execution-service.js';
import type { ExecutionWorkContext } from './durable-execution-worker.js';
import { ManifestRunFailedError, type ExecutionRunOptions, type ExecutionRunResult } from './execution-service.js';
import { SettingsMissingError, type VersionSettingView } from './capability-settings.js';
import { IntentNotFoundError } from './intent-service.js';
import {
  STEWARD_MAX_ATTEMPTS,
  type Steward,
  type StewardAttemptSummary,
  type StewardOutcome,
  type StewardProgressEvent,
  type StewardRunner,
  type StewardRunTrace,
} from './steward.js';
import { CheckVerdictSchema, StewardAttemptSchema, stewardCheckpoints } from './steward-checkpoints.js';

/** The intent cannot deliver outcomes yet: it has no confirmed version, or that version is not built. */
export class IntentNotBuiltError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntentNotBuiltError';
  }
}

/** An outcome of the intent is already queued or running. */
export class IntentOutcomeBusyError extends Error {
  constructor() {
    super('an outcome of this intent is already running; wait for it to finish or cancel it');
    this.name = 'IntentOutcomeBusyError';
  }
}

/** Only the person who asked for an outcome, or an admin, may cancel it. */
export class IntentOutcomeCancelForbiddenError extends Error {
  constructor() {
    super('only the person who asked for this outcome, or an admin, may cancel it');
    this.name = 'IntentOutcomeCancelForbiddenError';
  }
}

/**
 * The outcome was interrupted rather than cancelled. Interrupted by a
 * shutdown, it runs again and nothing is recorded for the stop; stopped by
 * its time limit, it ends timed out and {@link IntentOutcomeService.recordTimedOut}
 * records what `outcome` spent.
 */
export class IntentOutcomeInterruptedError extends Error {
  /** @param outcome how the Steward left the outcome when it stopped, with what it spent */
  constructor(readonly outcome: StewardOutcome) {
    super('the outcome was interrupted before it ended');
    this.name = 'IntentOutcomeInterruptedError';
  }
}

/** Port for the durable queue that runs intent-outcome jobs. */
export interface IntentOutcomeJobQueue {
  submitIntentOutcome(input: { organizationId: string; actorId: string; intentOutcome: IntentOutcomeJobRun; inputs: Record<string, unknown> }): IntentOutcomeJob;
  findJob(organizationId: string, id: string): ExecutionJob | null;
  findLatestByExclusiveKey(organizationId: string, exclusiveKey: string): ExecutionJob | null;
  cancelJob(organizationId: string, id: string): ExecutionJob;
  /** Resolves once the job ends or pauses; aborting `signal` first cancels the job. */
  waitForEnd(organizationId: string, id: string, signal?: AbortSignal): Promise<ExecutionJob>;
}

/** Where a running outcome's progress is published, and read back from any server. */
export interface IntentOutcomeProgressLog {
  publish(organizationId: string, jobId: string, event: StewardProgressEvent): void;
  /** The data of the job's stored events, oldest first; another organization's job reads as empty. */
  read(organizationId: string, jobId: string): unknown[];
}

/** Dependencies of {@link IntentOutcomeService}. */
export interface IntentOutcomeDeps {
  intents: {
    get(organizationId: string, id: string): { confirmedSeq: number | null };
    versions(organizationId: string, id: string): Array<{ seq: number; spec: IntentSpec }>;
  };
  /** The current build, with the settings it was built with when it declares any. */
  builds: { currentBuild(organizationId: string, intentId: string): (IntentBuild & { current: boolean; settings?: readonly VersionSettingView[] }) | null };
  steward: Pick<Steward, 'deliver'>;
  decisions: Pick<AutonomyGovernor, 'recordPerson'>;
  jobs: IntentOutcomeJobQueue;
  progress: IntentOutcomeProgressLog;
}

/** An outcome, and the build of the intent that produced it. */
export interface IntentOutcome extends StewardOutcome {
  intentId: string;
  intentSeq: number;
  buildId: string;
  manifestHash: string;
}

const RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const;

const IntentOutcomeSchema = z.strictObject({
  status: z.enum(['delivered', 'incomplete', 'failed']),
  output: z.string().nullable(),
  attempts: z.array(StewardAttemptSchema),
  missing: z.array(CheckVerdictSchema),
  costUsd: z.number(),
  budgetUsd: z.number(),
  reason: z.string(),
  detail: z.string().optional(),
  intentId: z.string(),
  intentSeq: z.number().int(),
  buildId: z.string(),
  manifestHash: z.string(),
}) satisfies z.ZodType<IntentOutcome>;

const StewardAttemptSummarySchema = z.strictObject({
  attempt: z.number().int(),
  executionId: z.string(),
  runStatus: z.enum(RUN_STATUSES),
  runCostUsd: z.number(),
  verifyCostUsd: z.number(),
  checks: z.number().int(),
  met: z.number().int(),
}) satisfies z.ZodType<StewardAttemptSummary>;

const StewardProgressEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('attempt-started'), attempt: z.number().int(), executionId: z.string() }),
  z.strictObject({ kind: z.literal('verify-started'), attempt: z.number().int() }),
  z.strictObject({ kind: z.literal('attempt-ended'), summary: StewardAttemptSummarySchema }),
]) satisfies z.ZodType<StewardProgressEvent>;

/** The stored form of a progress event: the job it belongs to and the event. */
const StoredProgressSchema = z.object({ executionId: z.string(), outcome: StewardProgressEventSchema });

/** The task's inputs, as the job stores them. */
const JobInputsSchema = z.record(z.string(), z.unknown());

/** Wraps a progress event for the run-event journal; the journal files it under the job's id. */
export function intentOutcomeProgressData(jobId: string, event: StewardProgressEvent): { executionId: string; outcome: StewardProgressEvent } {
  return { executionId: jobId, outcome: event };
}

/** How far an outcome got, from what the Steward reported as it went. */
export interface IntentOutcomeProgress {
  /** Most attempts the Steward makes at one outcome. */
  maxAttempts: number;
  /** The attempt under way and whether its agent runs or its result is being verified; null between attempts and once it ended. */
  current: { attempt: number; phase: 'run' | 'verify' } | null;
  /** Each attempt that ended, in order. */
  attempts: StewardAttemptSummary[];
  /** What the attempts that ended spent, runs and verification together. */
  spentUsd: number;
}

/**
 * An outcome as its job stands: its state, who asked for it and on what,
 * how far it got, and once it ended the outcome (or why it has none).
 */
export interface IntentOutcomeRunView {
  jobId: string;
  intentId: string;
  /** The confirmed version and build the outcome runs, pinned when it was asked for. */
  intentSeq: number;
  buildId: string;
  state: ExecutionState;
  /** The person who asked for it, who may cancel it, as may an admin. */
  startedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** The task's inputs. */
  inputs: Record<string, unknown>;
  progress: IntentOutcomeProgress;
  /** The outcome of a job that completed; null while it runs, and once it was cancelled, failed or timed out. */
  outcome: IntentOutcome | null;
  /** Why a job that failed or timed out has no outcome; null otherwise. */
  error: string | null;
}

/**
 * Delivers outcomes from the agent an intent's confirmed version was built
 * into: the Steward runs it, verifies every criterion and non-goal, and
 * revises within the intent's budget. Each outcome is recorded as a decision
 * of the person who asked for it, with what was missing when it fell short.
 *
 * An outcome is a durable job: {@link start} queues it and returns at once,
 * the queue's worker runs it through {@link runJob}, and its progress and
 * result stay readable from any server, after the request that asked for it
 * ended, until it is cancelled or ends. Each attempt is saved in the job's
 * checkpoints as it starts and ends, so an outcome a shutdown interrupts
 * continues from its attempts within the same budget instead of starting
 * over.
 */
export class IntentOutcomeService {
  constructor(private readonly deps: IntentOutcomeDeps) {}

  /**
   * Queue an outcome of the confirmed version's current build on `inputs`,
   * asked for by `userId`. The version and build are pinned here, so what
   * could never run is refused instead of queued.
   *
   * @throws IntentNotFoundError when the organization has no such intent.
   * @throws IntentNotBuiltError when its confirmed version has no current build.
   * @throws IntentOutcomeBusyError when another outcome of the intent is queued or running.
   * @throws SettingsMissingError when the build has no value for a setting it declares; nothing is queued and no model is called.
   */
  start(organizationId: string, intentId: string, userId: string, request: { inputs: Record<string, unknown> }): IntentOutcomeRunView {
    const intent = this.deps.intents.get(organizationId, intentId);
    if (intent.confirmedSeq === null) throw new IntentNotBuiltError('the intent has no confirmed version to deliver outcomes from');
    const spec = this.deps.intents.versions(organizationId, intentId).find((version) => version.seq === intent.confirmedSeq)?.spec;
    const build = this.deps.builds.currentBuild(organizationId, intentId);
    if (!spec || !build) throw new IntentNotBuiltError(`version ${intent.confirmedSeq} of the intent is not built yet; build it first`);
    // Every attempt would stop for the same missing value, so the outcome is refused before it is queued.
    const missing = (build.settings ?? []).filter((setting) => !setting.set);
    if (missing.length > 0) throw new SettingsMissingError(missing);
    let job: IntentOutcomeJob;
    try {
      job = this.deps.jobs.submitIntentOutcome({
        organizationId,
        actorId: userId,
        intentOutcome: { intentId, intentSeq: build.seq, buildId: build.id, manifestHash: build.manifestHash },
        inputs: request.inputs,
      });
    } catch (error) {
      if (error instanceof ExclusiveJobConflictError) throw new IntentOutcomeBusyError();
      throw error;
    }
    return this.viewOf(job);
  }

  /** The intent's newest outcome, finished or not, or null when it never had one. */
  latest(organizationId: string, intentId: string): IntentOutcomeRunView | null {
    this.deps.intents.get(organizationId, intentId);
    const job = this.deps.jobs.findLatestByExclusiveKey(organizationId, intentOutcomeExclusiveKey(intentId));
    return job?.kind === 'intent-outcome' && job.intentOutcome.intentId === intentId ? this.viewOf(job) : null;
  }

  /**
   * One outcome of the intent.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or no such outcome of it.
   */
  find(organizationId: string, intentId: string, jobId: string): IntentOutcomeRunView {
    return this.viewOf(this.jobOf(organizationId, intentId, jobId));
  }

  /**
   * Wait until the outcome ends, and return it as it then stands. Aborting
   * `signal` first cancels the outcome, so a caller that leaves stops its
   * spending; without one, the outcome runs on when the caller stops waiting.
   *
   * @throws ServerStoppingError when this server starts shutting down first.
   */
  async waitForEnd(organizationId: string, intentId: string, jobId: string, signal?: AbortSignal): Promise<IntentOutcomeRunView> {
    this.jobOf(organizationId, intentId, jobId);
    await this.deps.jobs.waitForEnd(organizationId, jobId, signal);
    return this.find(organizationId, intentId, jobId);
  }

  /**
   * Cancel an outcome that has not ended: the attempt under way is cancelled
   * and no further attempt starts, so it spends nothing more. An outcome
   * already ended is returned as it is.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or no such outcome of it.
   * @throws IntentOutcomeCancelForbiddenError when the caller neither asked for the outcome nor is an admin.
   */
  cancel(organizationId: string, intentId: string, jobId: string, caller: { userId: string; admin: boolean }): IntentOutcomeRunView {
    const job = this.jobOf(organizationId, intentId, jobId);
    if (isTerminalExecutionState(job.state)) return this.viewOf(job);
    if (!caller.admin && job.actorId !== caller.userId) throw new IntentOutcomeCancelForbiddenError();
    return this.viewOf(this.deps.jobs.cancelJob(organizationId, jobId));
  }

  /**
   * Deliver one intent-outcome job: the queue's worker calls this. An outcome
   * a person cancels is recorded with what it spent. One a shutdown
   * interrupts records nothing: it runs again, continuing from the attempts
   * it saved. One its time limit stops ends timed out, and the worker has
   * {@link recordTimedOut} record it.
   *
   * @throws IntentNotFoundError when the pinned version of the intent is gone.
   * @throws IntentOutcomeInterruptedError when the job was stopped without being cancelled.
   * @throws StewardCheckpointsInvalidError when the attempts it saved cannot be continued from.
   */
  async runJob(job: IntentOutcomeJob, context: ExecutionWorkContext): Promise<IntentOutcome> {
    const actorId = actorOf(job);
    const { organizationId } = job;
    const { intentId, intentSeq, buildId, manifestHash } = job.intentOutcome;
    const spec = this.deps.intents.versions(organizationId, intentId).find((version) => version.seq === intentSeq)?.spec;
    if (!spec) throw new IntentNotFoundError('intent version');
    const inputs = JobInputsSchema.parse(JSON.parse(job.inputJson));

    const outcome = await this.deps.steward.deliver({
      organizationId, manifestHash, inputs, spec, userId: actorId, signal: context.signal,
      onProgress: (event) => this.deps.progress.publish(organizationId, job.id, event),
      checkpoints: stewardCheckpoints(job.id, context.checkpoint),
    });
    // A cancelled job reads as cancelled at once; anything else that stops it (a shutdown, its time limit) is an interruption.
    if (context.signal.aborted && this.deps.jobs.findJob(organizationId, job.id)?.state !== 'cancelled') throw new IntentOutcomeInterruptedError(outcome);
    this.record(job, outcome.status, outcome.reason, outcome);
    return { ...outcome, intentId, intentSeq, buildId, manifestHash };
  }

  /**
   * Record an outcome that ended timed out, with what it spent until then.
   * The worker calls this inside the transition that ends the job timed out,
   * so it is recorded once, by the server whose attempt ended the job.
   * `cause` is what the attempt threw: an {@link IntentOutcomeInterruptedError}
   * carries the spend; anything else leaves it unknown, and the record says so.
   */
  recordTimedOut(job: IntentOutcomeJob, cause: unknown): void {
    const outcome = cause instanceof IntentOutcomeInterruptedError ? cause.outcome : null;
    const reason = outcome
      ? `the outcome ran out of time after ${outcome.attempts.length} attempt${outcome.attempts.length === 1 ? '' : 's'}, having spent $${outcome.costUsd.toFixed(4)} of $${outcome.budgetUsd.toFixed(4)}`
      : 'the outcome ran out of time; what it spent is not known';
    this.record(job, 'timed-out', reason, outcome);
  }

  /** Record how an outcome ended as a decision of the person who asked for it, with what it spent when that is known. */
  private record(job: IntentOutcomeJob, status: StewardOutcome['status'] | 'timed-out', reason: string, outcome: StewardOutcome | null): void {
    const { intentId, intentSeq, buildId } = job.intentOutcome;
    this.deps.decisions.recordPerson(job.organizationId, actorOf(job), {
      action: `intent.outcome.${status}`,
      subjectKind: 'intent',
      subjectId: intentId,
      reason,
      evidence: {
        buildId, intentSeq, status,
        ...(outcome ? {
          attempts: outcome.attempts.length, costUsd: outcome.costUsd, budgetUsd: outcome.budgetUsd,
          missing: outcome.missing.map((verdict) => ({ id: verdict.id, evidence: verdict.evidence })),
          executions: outcome.attempts.map((attempt) => attempt.executionId),
        } : { costUsd: null }),
      },
      ...(outcome ? { costUsd: outcome.costUsd } : {}),
    });
  }

  private jobOf(organizationId: string, intentId: string, jobId: string): IntentOutcomeJob {
    this.deps.intents.get(organizationId, intentId);
    const job = this.deps.jobs.findJob(organizationId, jobId);
    // Another organization's job, another kind of job, or another intent's outcome all read as missing.
    if (!job || job.kind !== 'intent-outcome' || job.intentOutcome.intentId !== intentId) throw new IntentNotFoundError('outcome');
    return job;
  }

  private viewOf(job: ExecutionJob): IntentOutcomeRunView {
    if (job.kind !== 'intent-outcome') throw new Error(`execution job ${job.id} is not an intent outcome`);
    const outcome = job.state === 'completed' && job.resultJson !== null ? IntentOutcomeSchema.parse(JSON.parse(job.resultJson)) : null;
    return {
      jobId: job.id,
      intentId: job.intentOutcome.intentId,
      intentSeq: job.intentOutcome.intentSeq,
      buildId: job.intentOutcome.buildId,
      state: job.state,
      startedBy: job.actorId,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      inputs: JobInputsSchema.parse(JSON.parse(job.inputJson)),
      progress: progressOf(this.deps.progress.read(job.organizationId, job.id), !isTerminalExecutionState(job.state)),
      outcome,
      error: job.state === 'failed' || job.state === 'timed-out' ? job.error : null,
    };
  }
}

/**
 * How far an outcome got, from its stored events. An outcome run again after
 * an interruption continues from the attempts it saved, reporting the one it
 * redoes again, so each attempt's newest summary is kept. An outcome that
 * saved no attempts starts over from its first, and only that pass is kept.
 */
function progressOf(stored: readonly unknown[], running: boolean): IntentOutcomeProgress {
  let attempts = new Map<number, StewardAttemptSummary>();
  let current: IntentOutcomeProgress['current'] = null;
  for (const data of stored) {
    const parsed = StoredProgressSchema.safeParse(data);
    if (!parsed.success) continue;
    const event = parsed.data.outcome;
    switch (event.kind) {
      case 'attempt-started':
        if (event.attempt === 1) attempts = new Map();
        current = { attempt: event.attempt, phase: 'run' };
        break;
      case 'verify-started':
        current = { attempt: event.attempt, phase: 'verify' };
        break;
      case 'attempt-ended':
        attempts.set(event.summary.attempt, event.summary);
        if (current?.attempt === event.summary.attempt) current = null;
        break;
    }
  }
  const ended = [...attempts.values()];
  return {
    maxAttempts: STEWARD_MAX_ATTEMPTS,
    current: running ? current : null,
    attempts: ended,
    spentUsd: ended.reduce((sum, attempt) => sum + attempt.runCostUsd + attempt.verifyCostUsd, 0),
  };
}

/** The person who asked for an outcome; every outcome job has one. */
function actorOf(job: IntentOutcomeJob): string {
  if (job.actorId === null) throw new Error(`intent outcome job ${job.id} has no person who asked for it`);
  return job.actorId;
}

/** Where a stopped run's spend is read: what its attempts recorded, and whether they stopped spending. */
export interface StewardRunSpend {
  runSpend(organizationId: string, executionId: string): RunSpend | null;
}

/** How a {@link durableStewardRunner} charges a run that stopped without a trace. */
export interface StewardRunChargeOptions {
  spend: StewardRunSpend;
  /** Longest wait for a stopped run's attempts to stop spending before it is charged as unknown. Defaults to ten seconds. */
  settleWaitMs?: number;
  /** How often the run's spend is read while it settles. Defaults to 50 ms. */
  pollMs?: number;
}

/** Default longest wait for a stopped run's spend to settle: a cancelled attempt stops within about a second. */
const DEFAULT_SETTLE_WAIT_MS = 10_000;
const DEFAULT_SETTLE_POLL_MS = 50;

/**
 * Runs the Steward's attempts as ordinary durable manifest runs, so an
 * intent-built agent keeps its grants, drift review, checkpoints and
 * execution records.
 *
 * A run that a cancel or a time limit stops, or that fails without a trace,
 * counts as a failed attempt charged what its attempts recorded spending,
 * once they stopped: settled spend, and the reservation of any call that
 * was still in flight when it was read. One whose attempts have not stopped
 * within `settleWaitMs`, or whose spend is not known, is charged its whole
 * run budget, or what it recorded when that is more. A run that pauses (for
 * a grant or a drift review) can still be resumed and spend the rest of its
 * budget, so it is charged the whole budget. Without `charge`, every run
 * that ended without a trace is charged its whole budget.
 */
export function durableStewardRunner(
  service: { run(manifestHash: string, organizationId: string, options: ExecutionRunOptions): Promise<ExecutionRunResult> },
  environment: string,
  charge?: StewardRunChargeOptions,
): StewardRunner {
  return {
    async execute(manifestHash: string, options: ExecuteOptions): Promise<StewardRunTrace> {
      const organizationId = options.organizationId;
      if (!organizationId) throw new Error('a steward run needs its organization');
      const budgetUsd = options.maxCostUsd ?? 0;
      const ended = (totalCost: number, error: string, status: StewardRunTrace['status'] = 'failed'): StewardRunTrace => ({ status, totalCost, error, nodeResults: {} });
      const stopped = async (error: string, status: StewardRunTrace['status'] = 'failed'): Promise<StewardRunTrace> =>
        ended(await stoppedRunCharge(charge, organizationId, options.executionId, budgetUsd), error, status);
      let result: ExecutionRunResult;
      try {
        result = await service.run(manifestHash, organizationId, {
          executionId: options.executionId, inputs: options.inputs, environment, organizationId, preview: true,
          // A steward run has no request of its own: canary segments see only its organization and environment.
          routing: { organizationId, environment },
          ...(options.memory ? { memory: [...options.memory] } : {}),
          ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (error) {
        // Only a run's own failure, already made safe to show, becomes the outcome's reason; anything else is a fault.
        if (error instanceof ManifestRunFailedError) return stopped(error.message);
        throw error;
      }
      switch (result.kind) {
        case 'success': return result.trace;
        // A paused run can be resumed and spend the rest of its budget.
        case 'paused': return ended(budgetUsd, `paused: ${result.reason}`);
        case 'cancelled': return stopped('cancelled', 'cancelled');
        default: return ended(budgetUsd, result.kind);
      }
    },
  };
}

/**
 * What a run that stopped without a trace is charged: what its attempts
 * recorded once they stopped spending, or, when they do not stop in time or
 * nothing is known, the larger of the run's budget and what they recorded.
 */
async function stoppedRunCharge(charge: StewardRunChargeOptions | undefined, organizationId: string, executionId: string, budgetUsd: number): Promise<number> {
  if (!charge) return budgetUsd;
  const deadline = Date.now() + (charge.settleWaitMs ?? DEFAULT_SETTLE_WAIT_MS);
  for (;;) {
    const spend = charge.spend.runSpend(organizationId, executionId);
    if (spend === null) return budgetUsd;
    if (spend.settled) return spend.spentUsd;
    if (Date.now() >= deadline) return Math.max(budgetUsd, spend.spentUsd);
    await new Promise((resolve) => setTimeout(resolve, charge.pollMs ?? DEFAULT_SETTLE_POLL_MS));
  }
}
