import { z } from 'zod';
import { isTerminalExecutionState, type ExecutionState, type IntentSpec } from '@promptsheon/shared';
import { parseEvaluationInputs } from '../agents/evaluation/evaluation.js';
import { PlanFailedError, PlannerUnavailableError } from '../agents/planner/errors.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { ExclusiveJobConflictError, type ArchitectJob, type ArchitectJobRun, type ExecutionJob } from '../repos/execution-job.js';
import type { AutonomyGovernor } from './autonomy-governor.js';
import { architectExclusiveKey, ServerStoppingError } from './durable-execution-service.js';
import type { ExecutionWorkContext } from './durable-execution-worker.js';
import { DATA_CLASSES, type CheckpointPort } from './execution-ports.js';
import { SettingsMissingError } from './capability-settings.js';
import { BuildBlockedError, type BuildTarget, type IntentBuildService, type IntentBuildView } from './intent-build-service.js';
import { IntentNotConfirmedError, IntentNotFoundError, type IntentService } from './intent-service.js';
import type { Steward, StewardTask } from './steward.js';
import { stewardCheckpoints } from './steward-checkpoints.js';

/**
 * Most dev cases one architect run evaluates; each is a full Steward outcome
 * (up to three runs and their verification), so this bounds a run's time.
 */
export const ARCHITECT_MAX_EVAL_CASES = 25;
/** Longest capability name a build accepts. */
const MAX_CAPABILITY_NAME_CHARS = 200;

const ARCHITECT_STEPS = ['plan', 'build', 'grants', 'evaluate'] as const;

/** The steps of an architect run, in order. */
export type ArchitectStepName = typeof ARCHITECT_STEPS[number];

/**
 * How one step ended: `done` it did its work, `reused` it found its work
 * already done for the confirmed version, `waiting` it needs a person,
 * `failed` it could not finish, `cancelled` the caller stopped it.
 */
export type ArchitectStepOutcome = 'done' | 'reused' | 'waiting' | 'failed' | 'cancelled';

const ArchitectStepSchema = z.strictObject({
  step: z.enum(ARCHITECT_STEPS),
  outcome: z.enum(['done', 'reused', 'waiting', 'failed', 'cancelled']),
  detail: z.string(),
  decisionId: z.string(),
});

/** One step of an architect run and the decision record it left. */
export type ArchitectStep = z.infer<typeof ArchitectStepSchema>;

const ArchitectCaseResultSchema = z.strictObject({
  caseId: z.string(),
  status: z.enum(['delivered', 'incomplete', 'failed']),
  costUsd: z.number(),
  budgetUsd: z.number(),
  reason: z.string(),
  /** Ids of the criteria and non-goals the last attempt did not meet. */
  missing: z.array(z.string()),
  /** The runs of the agent the Steward made, to open them. */
  executionIds: z.array(z.string()),
});

/** How one dev case fared when the Steward delivered it. */
export type ArchitectCaseResult = z.infer<typeof ArchitectCaseResultSchema>;

const ArchitectEvaluationSchema = z.strictObject({
  datasetId: z.string(),
  /** Dev cases the build has. */
  totalCases: z.number().int(),
  /** Dev cases selected for this run, at most {@link ARCHITECT_MAX_EVAL_CASES}. */
  cases: z.number().int(),
  evaluated: z.number().int(),
  passed: z.number().int(),
  passRate: z.number(),
  costUsd: z.number(),
  /** The intent's per-run budget times `cases`: the evaluation never starts a case past it. */
  capUsd: z.number(),
  /** Why evaluation stopped before every selected case, or null. */
  stoppedReason: z.string().nullable(),
  results: z.array(ArchitectCaseResultSchema),
});

/**
 * The build measured on its dev cases: each case delivered by the Steward
 * with every criterion and non-goal verified counts as passed. `passRate` is
 * over every selected case, so a case the cost cap or a failure left
 * unevaluated counts against it.
 */
export type ArchitectEvaluation = z.infer<typeof ArchitectEvaluationSchema>;

/** An access request of a build, as the report carries it (see `IntentGrantRequest`). */
const PendingGrantSchema = z.strictObject({
  id: z.string(),
  resource: z.string(),
  access: z.enum(['read', 'write', 'execute']),
  reason: z.string(),
  status: z.enum(['pending', 'granted', 'denied']),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  maxCalls: z.number().int().nullable(),
  callsUsed: z.number().int(),
  dataCeiling: z.enum(DATA_CLASSES).nullable(),
});

const ArchitectReportSchema = z.strictObject({
  intentId: z.string(),
  intentSeq: z.number().int(),
  status: z.enum(['built', 'awaiting-grants', 'failed', 'cancelled']),
  buildId: z.string().nullable(),
  manifestHash: z.string().nullable(),
  /** Access requests of the build still waiting for a person's decision. */
  pendingGrants: z.array(PendingGrantSchema),
  evaluation: ArchitectEvaluationSchema.nullable(),
  steps: z.array(ArchitectStepSchema),
});

/**
 * What an architect run did. `built`: built and evaluated. `awaiting-grants`:
 * built, but a person must decide its access requests before it is
 * evaluated. `failed`: a step could not finish. `cancelled`: the caller
 * stopped it.
 */
export type ArchitectReport = z.infer<typeof ArchitectReportSchema>;

const ArchitectProgressEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('step-started'), step: z.enum(ARCHITECT_STEPS) }),
  z.strictObject({ kind: z.literal('step-ended'), step: ArchitectStepSchema }),
  z.strictObject({ kind: z.literal('case-started'), caseId: z.string(), index: z.number().int(), total: z.number().int() }),
  z.strictObject({ kind: z.literal('case-ended'), result: ArchitectCaseResultSchema, total: z.number().int() }),
]);

/**
 * What a running architect reports as it goes: a step starting or ending,
 * and a dev case starting (1-based `index` of `total`) or ending.
 */
export type ArchitectProgressEvent = z.infer<typeof ArchitectProgressEventSchema>;

/** The stored form of a progress event: the job it belongs to and the event. */
const StoredProgressSchema = z.object({ executionId: z.string(), architect: ArchitectProgressEventSchema });

/** Wraps a progress event for the run-event journal; the journal files it under the job's id. */
export function architectProgressData(jobId: string, event: ArchitectProgressEvent): { executionId: string; architect: ArchitectProgressEvent } {
  return { executionId: jobId, architect: event };
}

/** How far an architect run got, from what it reported as it went. */
export interface ArchitectProgress {
  /** The newest outcome of each step that ended, in step order. */
  steps: ArchitectStep[];
  /** The step under way, or null between steps and once the run ended. */
  current: ArchitectStepName | null;
  /** Dev cases evaluated so far and how many are selected, once evaluation started. */
  cases: { done: number; total: number } | null;
  /** Each dev case evaluated so far, in the order it ended. */
  results: ArchitectCaseResult[];
}

/**
 * An architect run as its job stands: its state, who started it, how far
 * it got, and once it ended its report (or why it has none).
 */
export interface ArchitectRunView {
  jobId: string;
  intentId: string;
  state: ExecutionState;
  /** The person who started it, who may cancel it, as may an admin. */
  startedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  progress: ArchitectProgress;
  /** The report of a run that ended with one; null while it runs, and for a run cancelled before it started. */
  report: ArchitectReport | null;
  /** Why a run that failed or timed out has no report; null otherwise. */
  error: string | null;
}

/** What the caller chooses for a first build: where it goes and what the new capability is called. */
export interface ArchitectRequest {
  /** Project of the intent's workspace to build into; needed only when nothing was built from the intent before. */
  projectId?: string;
  /** Name of a new capability; defaults to the intent's goal. */
  capabilityName?: string;
  signal?: AbortSignal;
  /** Told each step and dev case as it starts and ends. */
  onProgress?: (event: ArchitectProgressEvent) => void;
  /**
   * Where each evaluated dev case, and each attempt the Steward makes at a
   * case, is saved under `executionId`: a run resumed after an interruption
   * skips the cases it already evaluated, and continues the case it was on
   * from the attempts it saved, counting what they spent.
   */
  checkpoint?: { executionId: string; port: CheckpointPort };
  /**
   * Whether a stop the signal reports is an interruption (a server shutting
   * down, a run out of time) rather than a person cancelling: an
   * interrupted run records nothing more and ends with {@link ArchitectInterruptedError}.
   */
  isInterrupted?: () => boolean;
}

/** An architect run of the intent is already under way. */
export class ArchitectBusyError extends Error {
  constructor() {
    super('the architect is already working on this intent; wait for it to finish');
    this.name = 'ArchitectBusyError';
  }
}

/** Only the person who started an architect run, or an admin, may cancel it. */
export class ArchitectCancelForbiddenError extends Error {
  constructor() {
    super('only the person who started this architect run, or an admin, may cancel it');
    this.name = 'ArchitectCancelForbiddenError';
  }
}

/** How far an interrupted architect run got. */
export interface ArchitectInterruption {
  /** The step under way. */
  step: ArchitectStepName;
  intentSeq: number;
  /** The build being evaluated, once evaluation started. */
  buildId: string | null;
  /** What evaluation spent that no step's decision has recorded yet. */
  spentUsd: number;
}

/**
 * The run was interrupted rather than cancelled. Interrupted by a shutdown,
 * it resumes and nothing is recorded for the stop; stopped by its time
 * limit, it ends timed out and {@link ArchitectService.recordTimedOut}
 * records how far it got.
 */
export class ArchitectInterruptedError extends Error {
  constructor(readonly interruption: ArchitectInterruption) {
    super('the architect run was interrupted before it ended');
    this.name = 'ArchitectInterruptedError';
  }
}

/** Port for the durable queue that runs architect jobs. */
export interface ArchitectJobQueue {
  submitArchitect(input: { organizationId: string; actorId: string; architect: ArchitectJobRun }): ArchitectJob;
  findJob(organizationId: string, id: string): ExecutionJob | null;
  findLatestByExclusiveKey(organizationId: string, exclusiveKey: string): ExecutionJob | null;
  cancelJob(organizationId: string, id: string): ExecutionJob;
  waitForEnd(organizationId: string, id: string): Promise<ExecutionJob>;
}

/** Where a running architect's progress is published, and read back from any server. */
export interface ArchitectProgressLog {
  publish(organizationId: string, jobId: string, event: ArchitectProgressEvent): void;
  /** The data of the job's stored events, oldest first; another organization's job reads as empty. */
  read(organizationId: string, jobId: string): unknown[];
}

/** Nothing was built from the intent yet, so the caller must say which project to build into. */
export class ArchitectProjectRequiredError extends Error {
  constructor() {
    super('nothing was built from this intent yet: choose a project of its workspace to build into');
    this.name = 'ArchitectProjectRequiredError';
  }
}

/** Dependencies of {@link ArchitectService}. Deciding access requests is deliberately not among them. */
export interface ArchitectServiceDeps {
  intents: Pick<IntentService, 'get' | 'versions' | 'latestPlan' | 'plan'>;
  builds: Pick<IntentBuildService, 'build' | 'builds' | 'currentBuild'>;
  /** The project a capability of the organization belongs to, or null. */
  capabilityProject(capabilityId: string, organizationId: string): string | null;
  /** The workspace of a project of the organization, or null when it is not the organization's. */
  projectWorkspace(projectId: string, organizationId: string): string | null;
  jobs: ArchitectJobQueue;
  progress: ArchitectProgressLog;
  /** The cases of a dataset of the organization, in order, or null when it is not the organization's. */
  datasetCases(datasetId: string, organizationId: string): Array<{ id: string; inputs: string }> | null;
  steward: Pick<Steward, 'deliver'>;
  decisions: Pick<AutonomyGovernor, 'recordPerson'>;
}

/** What a step did, the decision record's evidence for it, and what it hands to the next step. */
interface StepResult<T> {
  outcome: ArchitectStepOutcome;
  detail: string;
  evidence: Record<string, unknown>;
  costUsd?: number;
  value: T;
}

/** A step that could not finish for a reason that is safe to show the caller. */
class StepFailedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StepFailedError';
  }
}

/**
 * The Architect turns an intent's confirmed version into a working agent
 * with no further person in the loop, except where one is required: it plans
 * the version unless it is already planned, builds the plan unless it is
 * already built, and then stops if the build asked for access no one has
 * decided yet, since access is granted only by a person other than the one
 * who made the build. Otherwise it evaluates the build on its dev cases:
 * the Steward delivers each case and a verifier checks every criterion and
 * non-goal, within the intent's per-run budget for each case. No release is
 * made. Every step is recorded as a decision of the person who started it.
 *
 * A run is a durable job: {@link start} queues it and returns at once, the
 * queue's worker runs it through {@link runJob}, and its
 * progress and report stay readable from any server, after the request
 * that started it ended, until the run is cancelled or ends.
 */
export class ArchitectService {
  constructor(private readonly deps: ArchitectServiceDeps) {}

  /**
   * Queue an architect run of the intent's confirmed version, started by
   * `userId`. What can be checked before it runs is checked here, so a
   * request that could never run is refused instead of queued.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or the project is not its workspace's.
   * @throws IntentNotConfirmedError when the intent has no confirmed version.
   * @throws ArchitectProjectRequiredError when a build is needed and no project was given.
   * @throws ArchitectBusyError when another architect run of the intent is queued or running.
   */
  start(organizationId: string, intentId: string, userId: string, request: Pick<ArchitectRequest, 'projectId' | 'capabilityName'> = {}): ArchitectRunView {
    const intent = this.deps.intents.get(organizationId, intentId);
    if (intent.confirmedSeq === null) throw new IntentNotConfirmedError(null);
    if (request.projectId !== undefined) {
      if (this.deps.projectWorkspace(request.projectId, organizationId) !== intent.workspaceId) throw new IntentNotFoundError('project');
    } else if (!this.deps.builds.currentBuild(organizationId, intentId) && this.previousProject(organizationId, intentId) === null) {
      throw new ArchitectProjectRequiredError();
    }
    let job: ArchitectJob;
    try {
      job = this.deps.jobs.submitArchitect({
        organizationId,
        actorId: userId,
        architect: { intentId, projectId: request.projectId ?? null, capabilityName: request.capabilityName ?? null },
      });
    } catch (error) {
      if (error instanceof ExclusiveJobConflictError) throw new ArchitectBusyError();
      throw error;
    }
    return this.viewOf(job);
  }

  /** The intent's newest architect run, finished or not, or null when it never had one. */
  latest(organizationId: string, intentId: string): ArchitectRunView | null {
    this.deps.intents.get(organizationId, intentId);
    const job = this.deps.jobs.findLatestByExclusiveKey(organizationId, architectExclusiveKey(intentId));
    return job?.kind === 'architect' && job.architect.intentId === intentId ? this.viewOf(job) : null;
  }

  /**
   * One architect run of the intent.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or no such run of it.
   */
  find(organizationId: string, intentId: string, jobId: string): ArchitectRunView {
    return this.viewOf(this.jobOf(organizationId, intentId, jobId));
  }

  /**
   * Wait until the run ends (or pauses), and return it as it then stands. The
   * run is not cancelled when the caller stops waiting.
   *
   * @throws ServerStoppingError when this server starts shutting down first.
   */
  async waitForEnd(organizationId: string, intentId: string, jobId: string): Promise<ArchitectRunView> {
    this.jobOf(organizationId, intentId, jobId);
    await this.deps.jobs.waitForEnd(organizationId, jobId);
    return this.find(organizationId, intentId, jobId);
  }

  /**
   * Cancel a run that has not ended: it stops before its next step or dev
   * case, and the case under way is cancelled with it, so it spends nothing
   * more. A run already ended is returned as it is.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or no such run of it.
   * @throws ArchitectCancelForbiddenError when the caller neither started the run nor is an admin.
   */
  cancel(organizationId: string, intentId: string, jobId: string, caller: { userId: string; admin: boolean }): ArchitectRunView {
    const job = this.jobOf(organizationId, intentId, jobId);
    if (isTerminalExecutionState(job.state)) return this.viewOf(job);
    if (!caller.admin && job.actorId !== caller.userId) throw new ArchitectCancelForbiddenError();
    return this.viewOf(this.deps.jobs.cancelJob(organizationId, jobId));
  }

  /**
   * Run one architect job: the queue's worker calls this. A run interrupted
   * by a shutdown is handed back to the queue and resumes from the dev cases
   * and attempts it saved; one a person cancels records how far it got and stops; one its
   * time limit stops ends timed out, and the worker has {@link recordTimedOut}
   * record it.
   */
  async runJob(job: ArchitectJob, context: ExecutionWorkContext): Promise<ArchitectReport> {
    if (job.actorId === null) throw new Error(`architect job ${job.id} has no person who started it`);
    const { intentId, projectId, capabilityName } = job.architect;
    return this.run(job.organizationId, intentId, job.actorId, {
      ...(projectId === null ? {} : { projectId }),
      ...(capabilityName === null ? {} : { capabilityName }),
      signal: context.signal,
      checkpoint: { executionId: job.id, port: context.checkpoint },
      onProgress: (event) => this.deps.progress.publish(job.organizationId, job.id, event),
      // A cancelled job reads as cancelled at once; anything else that stops it (a shutdown, its time limit) is an interruption.
      isInterrupted: () => this.deps.jobs.findJob(job.organizationId, job.id)?.state !== 'cancelled',
    });
  }

  /**
   * Record a run that ended timed out as a decision of the person who
   * started it, on the step under way, with what its evaluation spent that
   * no step recorded. The worker calls this inside the transition that ends
   * the job timed out, so it is recorded once, by the server whose attempt
   * ended the job. `cause` is what the attempt threw: an
   * {@link ArchitectInterruptedError} says how far it got; with anything
   * else, the step is read from the run's progress and the spend is unknown.
   */
  recordTimedOut(job: ArchitectJob, cause: unknown): void {
    if (job.actorId === null) throw new Error(`architect job ${job.id} has no person who started it`);
    const interruption = cause instanceof ArchitectInterruptedError ? cause.interruption : null;
    const progress = progressOf(this.deps.progress.read(job.organizationId, job.id), true);
    const step = interruption?.step ?? progress.current ?? progress.steps.at(-1)?.step ?? 'plan';
    const spentUsd = interruption?.spentUsd ?? null;
    this.deps.decisions.recordPerson(job.organizationId, job.actorId, {
      action: `architect.${step}`,
      subjectKind: 'intent',
      subjectId: job.architect.intentId,
      reason: spentUsd === null
        ? `the run ran out of time during ${step}; what it spent is not known`
        : `the run ran out of time during ${step}, after its evaluation spent $${spentUsd.toFixed(4)}`,
      evidence: {
        outcome: 'timed-out', costUsd: spentUsd,
        ...(interruption ? { intentSeq: interruption.intentSeq } : {}),
        ...(interruption?.buildId ? { buildId: interruption.buildId } : {}),
      },
      ...(spentUsd === null ? {} : { costUsd: spentUsd }),
    });
  }

  /**
   * Plan, build and evaluate the intent's confirmed version, here and now.
   * {@link runJob} runs a queued run through this.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or the project is not its workspace's.
   * @throws IntentNotConfirmedError when the intent has no confirmed version, or it changes during the run.
   * @throws ArchitectProjectRequiredError when a build is needed and no project was given.
   * @throws ArchitectInterruptedError when the signal stopped the run and `isInterrupted` says it was not cancelled.
   */
  async run(organizationId: string, intentId: string, userId: string, request: ArchitectRequest = {}): Promise<ArchitectReport> {
    const intent = this.deps.intents.get(organizationId, intentId);
    const seq = intent.confirmedSeq;
    if (seq === null) throw new IntentNotConfirmedError(null);
    return new ArchitectRun(this.deps, organizationId, intentId, userId, seq, request).run();
  }

  private previousProject(organizationId: string, intentId: string): string | null {
    const previous = this.deps.builds.builds(organizationId, intentId)[0];
    return previous ? this.deps.capabilityProject(previous.capabilityId, organizationId) : null;
  }

  private jobOf(organizationId: string, intentId: string, jobId: string): ArchitectJob {
    this.deps.intents.get(organizationId, intentId);
    const job = this.deps.jobs.findJob(organizationId, jobId);
    // Another organization's job, another kind of job, or another intent's run all read as missing.
    if (!job || job.kind !== 'architect' || job.architect.intentId !== intentId) throw new IntentNotFoundError('architect run');
    return job;
  }

  private viewOf(job: ExecutionJob): ArchitectRunView {
    if (job.kind !== 'architect') throw new Error(`execution job ${job.id} is not an architect run`);
    const report = job.state === 'completed' && job.resultJson !== null ? ArchitectReportSchema.parse(JSON.parse(job.resultJson)) : null;
    return {
      jobId: job.id,
      intentId: job.architect.intentId,
      state: job.state,
      startedBy: job.actorId,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      progress: progressOf(this.deps.progress.read(job.organizationId, job.id), !isTerminalExecutionState(job.state)),
      report,
      error: job.state === 'failed' || job.state === 'timed-out' ? job.error : null,
    };
  }
}

/**
 * How far a run got, from its stored events. A run resumed after an
 * interruption reports its steps again, so each step's newest outcome is
 * kept, and each case's newest result.
 */
function progressOf(stored: readonly unknown[], running: boolean): ArchitectProgress {
  const steps = new Map<ArchitectStepName, ArchitectStep>();
  const results = new Map<string, ArchitectCaseResult>();
  let current: ArchitectStepName | null = null;
  let total: number | null = null;
  for (const data of stored) {
    const parsed = StoredProgressSchema.safeParse(data);
    if (!parsed.success) continue;
    const event = parsed.data.architect;
    switch (event.kind) {
      case 'step-started':
        current = event.step;
        break;
      case 'step-ended':
        steps.set(event.step.step, event.step);
        if (current === event.step.step) current = null;
        break;
      case 'case-started':
        total = event.total;
        break;
      case 'case-ended':
        total = event.total;
        results.delete(event.result.caseId);
        results.set(event.result.caseId, event.result);
        break;
    }
  }
  return {
    steps: ARCHITECT_STEPS.flatMap((step) => steps.get(step) ?? []),
    current: running ? current : null,
    cases: total === null ? null : { done: results.size, total },
    results: [...results.values()],
  };
}

/** Id of the checkpoint a dev case's result is saved under. */
const caseStepId = (caseId: string): string => `architect.case:${caseId}`;

/** Prefix of the checkpoints the Steward saves its attempts at a dev case of a build under. */
const caseAttemptStepPrefix = (buildId: string, caseId: string): string => `architect.case-attempt:${buildId}:${caseId}:`;

/** One run of the architect over one confirmed version; it records each step as it goes. */
class ArchitectRun {
  private readonly steps: ArchitectStep[] = [];
  private readonly signal: AbortSignal | undefined;
  /** What evaluation has spent so far, so a step that fails part way still records it. */
  private spentUsd = 0;
  /** The step under way, or the one about to start; an interruption reports it. */
  private step: ArchitectStepName = 'plan';
  /** The build under evaluation, once evaluation started. */
  private buildId: string | null = null;

  constructor(
    private readonly deps: ArchitectServiceDeps,
    private readonly organizationId: string,
    private readonly intentId: string,
    private readonly userId: string,
    private readonly seq: number,
    private readonly request: ArchitectRequest,
  ) {
    this.signal = request.signal;
  }

  async run(): Promise<ArchitectReport> {
    const report = (status: ArchitectReport['status'], build: IntentBuildView | null, evaluation: ArchitectEvaluation | null = null): ArchitectReport => ({
      intentId: this.intentId, intentSeq: this.seq, status, buildId: build?.id ?? null, manifestHash: build?.manifestHash ?? null,
      pendingGrants: build?.grants.filter((grant) => grant.status === 'pending') ?? [], evaluation, steps: this.steps,
    });

    if (this.cancelled('plan')) return report('cancelled', null);
    if ((await this.attempt('plan', () => this.plan())) === null) return report('failed', null);

    if (this.cancelled('build')) return report('cancelled', null);
    const build = await this.attempt('build', async () => this.build());
    if (!build) return report('failed', null);
    // A build missing a setting refuses every run, so evaluating it would only fail; the settings are asked for when building by hand.
    const unset = build.settings.filter((setting) => !setting.set);
    if (unset.length > 0) {
      this.record('evaluate', 'failed', new SettingsMissingError(unset).message, { buildId: build.id, settings: unset.map((setting) => setting.key) });
      return report('failed', build);
    }

    const pending = build.grants.filter((grant) => grant.status === 'pending');
    if (pending.length > 0) {
      this.record('grants', 'waiting', `${pending.length} access request${pending.length === 1 ? '' : 's'} wait for a person other than the one who made the build to decide: ${pending.map((grant) => `${grant.access} ${grant.resource}`).join(', ')}`, { buildId: build.id, pending: pending.map((grant) => grant.id) });
      return report('awaiting-grants', build);
    }
    const denied = build.grants.filter((grant) => grant.status === 'denied').length;
    this.record('grants', 'done', build.grants.length === 0 ? 'the build asks for no access' : `every access request is decided${denied > 0 ? `; ${denied} denied, so the agent runs without that access` : ''}`, { buildId: build.id });

    if (this.cancelled('evaluate')) return report('cancelled', build);
    const spec = this.deps.intents.versions(this.organizationId, this.intentId).find((version) => version.seq === this.seq)?.spec;
    if (!spec) throw new IntentNotFoundError('intent version');
    const evaluation = await this.attempt('evaluate', () => this.evaluate(build, spec));
    if (!evaluation) return report('failed', build);
    if (evaluation === 'cancelled') return report('cancelled', build);
    return report('built', build, evaluation);
  }

  /** Plan the confirmed version unless its newest plan is already of that version. */
  private async plan(): Promise<StepResult<number>> {
    const latest = this.deps.intents.latestPlan(this.organizationId, this.intentId);
    if (latest && latest.plan.intentSeq === this.seq) {
      return { outcome: 'reused', detail: `version ${this.seq} is already planned`, evidence: {}, value: this.seq };
    }
    const made = await this.deps.intents.plan(this.organizationId, this.intentId, this.userId, this.seq);
    return {
      outcome: 'done',
      detail: `planned ${made.plan.nodes.length} agent${made.plan.nodes.length === 1 ? '' : 's'} with ${made.plan.devCases.length} dev and ${made.plan.sealedCases.length} sealed cases`,
      evidence: { nodes: made.plan.nodes.length, grantRequests: made.plan.grantRequests.length },
      value: this.seq,
    };
  }

  /**
   * The newest build of the confirmed version, or a new one: into the
   * capability the intent was last built into when the caller names no other
   * project, else a new capability in the project the caller names.
   */
  private build(): StepResult<IntentBuildView> {
    const current = this.deps.builds.currentBuild(this.organizationId, this.intentId);
    if (current) {
      return { outcome: 'reused', detail: `version ${this.seq} is already built as capability version ${current.version}`, evidence: { buildId: current.id, manifestHash: current.manifestHash }, value: current };
    }
    const built = this.deps.builds.build(this.organizationId, this.intentId, this.userId, this.target());
    return {
      outcome: 'done',
      detail: `built capability version ${built.version} asking for ${built.grants.length} access request${built.grants.length === 1 ? '' : 's'}`,
      evidence: { buildId: built.id, manifestHash: built.manifestHash, grants: built.grants.length },
      value: built,
    };
  }

  private target(): BuildTarget {
    const { projectId, capabilityName } = this.request;
    const previous = this.deps.builds.builds(this.organizationId, this.intentId)[0];
    const previousProject = previous ? this.deps.capabilityProject(previous.capabilityId, this.organizationId) : null;
    if (previous && previousProject && (projectId === undefined || projectId === previousProject) && capabilityName === undefined) {
      return { seq: this.seq, projectId: previousProject, capabilityId: previous.capabilityId };
    }
    if (projectId === undefined) {
      if (previousProject) return { seq: this.seq, projectId: previousProject, capabilityName: this.capabilityName() };
      throw new ArchitectProjectRequiredError();
    }
    return { seq: this.seq, projectId, capabilityName: this.capabilityName() };
  }

  private capabilityName(): string {
    const named = this.request.capabilityName?.trim();
    if (named) return named.slice(0, MAX_CAPABILITY_NAME_CHARS);
    return this.deps.intents.get(this.organizationId, this.intentId).head.spec.goal.trim().slice(0, MAX_CAPABILITY_NAME_CHARS);
  }

  /**
   * Deliver each selected dev case through the Steward, giving each at most
   * the intent's per-run budget and never more than what is left of the
   * evaluation's cap, and stopping once the cap is spent.
   */
  private async evaluate(build: IntentBuildView, spec: IntentSpec): Promise<StepResult<ArchitectEvaluation | 'cancelled'>> {
    this.buildId = build.id;
    if (build.devDatasetId === null) throw new StepFailedError('the build has no dev cases to evaluate it on');
    const all = this.deps.datasetCases(build.devDatasetId, this.organizationId);
    if (all === null) throw new IntentNotFoundError('dev dataset');
    if (all.length === 0) throw new StepFailedError('the build has no dev cases to evaluate it on');
    const selected = all.slice(0, ARCHITECT_MAX_EVAL_CASES);
    const perCase = spec.budget.maxCostUsdPerRun;
    const capUsd = perCase * selected.length;
    const results: ArchitectCaseResult[] = [];
    const saved = await this.savedCases(build.id);
    let spent = 0;
    let stoppedReason: string | null = null;
    let cancelled = false;

    for (const [index, testCase] of selected.entries()) {
      const done = saved.get(testCase.id);
      if (done) {
        // Evaluated before an interruption: its result and what it spent stand.
        results.push(done);
        spent += done.costUsd;
        this.spentUsd = spent;
        continue;
      }
      if (this.stopped()) {
        cancelled = true;
        break;
      }
      const remaining = capUsd - spent;
      if (remaining <= 0) {
        stoppedReason = `the evaluation's cost cap of $${capUsd.toFixed(4)} is spent`;
        break;
      }
      let inputs: Record<string, unknown>;
      try {
        inputs = parseEvaluationInputs(testCase.inputs);
      } catch (error) {
        throw new StepFailedError(`dev case ${testCase.id} has unreadable inputs`, { cause: error });
      }
      const budgetUsd = Math.min(perCase, remaining);
      this.report({ kind: 'case-started', caseId: testCase.id, index: index + 1, total: selected.length });
      const outcome = await this.deps.steward.deliver({
        organizationId: this.organizationId,
        manifestHash: build.manifestHash,
        inputs,
        spec: { criteria: spec.criteria, nonGoals: spec.nonGoals, budget: { ...spec.budget, maxCostUsdPerRun: budgetUsd } },
        userId: this.userId,
        ...(this.signal ? { signal: this.signal } : {}),
        ...this.caseCheckpoints(build.id, testCase.id),
      });
      spent += outcome.costUsd;
      this.spentUsd = spent;
      if (this.stopped()) {
        cancelled = true;
        break;
      }
      const result: ArchitectCaseResult = {
        caseId: testCase.id, status: outcome.status, costUsd: outcome.costUsd, budgetUsd, reason: outcome.reason,
        missing: outcome.missing.map((verdict) => verdict.id), executionIds: outcome.attempts.map((attempt) => attempt.executionId),
      };
      results.push(result);
      await this.saveCase(build.id, result);
      this.report({ kind: 'case-ended', result, total: selected.length });
      // A case that spent past what it was given leaves no room it can be trusted with; stop so the cap holds.
      if (outcome.costUsd > budgetUsd) {
        stoppedReason = `dev case ${testCase.id} spent $${outcome.costUsd.toFixed(4)} of a $${budgetUsd.toFixed(4)} budget; evaluation stopped to keep within the cap`;
        break;
      }
    }

    const passed = results.filter((result) => result.status === 'delivered').length;
    const evaluation: ArchitectEvaluation = {
      datasetId: build.devDatasetId, totalCases: all.length, cases: selected.length, evaluated: results.length, passed,
      passRate: passed / selected.length, costUsd: spent, capUsd, stoppedReason, results,
    };
    const evidence = { buildId: build.id, cases: selected.length, evaluated: results.length, passed, capUsd, stoppedReason, executions: results.flatMap((result) => result.executionIds) };
    if (cancelled) return { outcome: 'cancelled', detail: `cancelled after ${results.length} of ${selected.length} dev cases`, evidence, costUsd: spent, value: 'cancelled' };
    return {
      outcome: 'done',
      detail: `${passed} of ${selected.length} dev cases delivered with every check verified, for $${spent.toFixed(4)} of a $${capUsd.toFixed(4)} cap${stoppedReason ? `; ${stoppedReason}` : ''}`,
      evidence, costUsd: spent, value: evaluation,
    };
  }

  /**
   * Run one step and record how it ended. A failure the caller can act on
   * ends the run with a reason safe to show; anything else is recorded and
   * propagates.
   */
  private async attempt<T>(step: ArchitectStepName, work: () => Promise<StepResult<T>>): Promise<T | null> {
    this.step = step;
    this.report({ kind: 'step-started', step });
    let result: StepResult<T>;
    try {
      result = await work();
    } catch (error) {
      // An interrupted run resumes or ends timed out; it records no failure for a step it did not finish.
      if (error instanceof ArchitectInterruptedError) throw error;
      if (error instanceof ServerStoppingError) throw this.interrupted();
      const reason = safeFailure(error);
      if (reason === null) {
        if (isCallerError(error)) throw error;
        this.record(step, 'failed', 'the step failed unexpectedly', {}, this.spentUsd);
        throw error;
      }
      this.record(step, 'failed', reason, {}, this.spentUsd);
      return null;
    }
    this.record(step, result.outcome, result.detail, result.evidence, result.costUsd);
    return result.value;
  }

  /** Record that the caller cancelled before `step`, if they did. */
  private cancelled(step: ArchitectStepName): boolean {
    this.step = step;
    if (!this.stopped()) return false;
    this.record(step, 'cancelled', 'cancelled before the step started', {});
    return true;
  }

  /**
   * Whether a person cancelled the run.
   *
   * @throws ArchitectInterruptedError when the run was stopped some other way; it resumes later.
   */
  private stopped(): boolean {
    if (!this.signal?.aborted) return false;
    if (this.request.isInterrupted?.()) throw this.interrupted();
    return true;
  }

  private interrupted(): ArchitectInterruptedError {
    return new ArchitectInterruptedError({ step: this.step, intentSeq: this.seq, buildId: this.buildId, spentUsd: this.spentUsd });
  }

  /** Tell the caller how far the run got; a listener that fails never stops the run. */
  private report(event: ArchitectProgressEvent): void {
    try {
      this.request.onProgress?.(event);
    } catch {
      // Progress is a view of the run; the decision records stay authoritative.
    }
  }

  /** Dev cases of `buildId` an earlier attempt of this run evaluated, by case id. */
  private async savedCases(buildId: string): Promise<Map<string, ArchitectCaseResult>> {
    const saved = new Map<string, ArchitectCaseResult>();
    const checkpoint = this.request.checkpoint;
    if (!checkpoint) return saved;
    for (const entry of await checkpoint.port.list(checkpoint.executionId)) {
      if (entry.state !== 'completed' || entry.metadata?.['buildId'] !== buildId) continue;
      const parsed = ArchitectCaseResultSchema.safeParse(safeJson(entry.output));
      if (parsed.success && entry.stepId === caseStepId(parsed.data.caseId)) saved.set(parsed.data.caseId, parsed.data);
    }
    return saved;
  }

  /**
   * Where the Steward saves each attempt at a dev case, so a case a shutdown
   * interrupts continues from its attempts, and what they spent still counts
   * toward the case's budget and the evaluation's cap.
   */
  private caseCheckpoints(buildId: string, caseId: string): Pick<StewardTask, 'checkpoints'> {
    const checkpoint = this.request.checkpoint;
    return checkpoint ? { checkpoints: stewardCheckpoints(checkpoint.executionId, checkpoint.port, caseAttemptStepPrefix(buildId, caseId)) } : {};
  }

  private async saveCase(buildId: string, result: ArchitectCaseResult): Promise<void> {
    const checkpoint = this.request.checkpoint;
    if (!checkpoint) return;
    await checkpoint.port.save({
      executionId: checkpoint.executionId,
      stepId: caseStepId(result.caseId),
      state: 'completed',
      output: JSON.stringify(result),
      metadata: { buildId, costUsd: result.costUsd },
    });
  }

  private record(step: ArchitectStepName, outcome: ArchitectStepOutcome, detail: string, evidence: Record<string, unknown>, costUsd?: number): void {
    const decision = this.deps.decisions.recordPerson(this.organizationId, this.userId, {
      action: `architect.${step}`,
      subjectKind: 'intent',
      subjectId: this.intentId,
      reason: detail,
      evidence: { ...evidence, outcome, intentSeq: this.seq },
      ...(costUsd === undefined ? {} : { costUsd }),
    });
    const recorded: ArchitectStep = { step, outcome, detail, decisionId: decision.id };
    this.steps.push(recorded);
    this.report({ kind: 'step-ended', step: recorded });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Why a step failed, in words safe to show the caller, or null when the failure is not one a step reports. */
function safeFailure(error: unknown): string | null {
  if (error instanceof StepFailedError) return error.message;
  if (error instanceof PlanFailedError) return `planning failed: ${error.message}`;
  if (error instanceof PlannerUnavailableError) return 'the planner could not reach its model; try again later';
  if (error instanceof BuildBlockedError) return `${error.message} (${error.findings.length} finding${error.findings.length === 1 ? '' : 's'}); change the intent and confirm it again`;
  if (error instanceof CostCapExceededError) return error.message;
  return null;
}

/**
 * Failures about the caller's request, or a confirmation that moved on
 * during the run, rather than the step's work: they propagate without a
 * failed-step record.
 */
function isCallerError(error: unknown): boolean {
  return error instanceof ArchitectProjectRequiredError || error instanceof IntentNotFoundError || error instanceof IntentNotConfirmedError;
}
