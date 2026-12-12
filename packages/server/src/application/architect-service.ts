import type { IntentSpec } from '@promptsheon/shared';
import { parseEvaluationInputs } from '../agents/evaluation/evaluation.js';
import { PlanFailedError, PlannerUnavailableError } from '../agents/planner/errors.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import type { IntentGrantRequest } from '../repos/intent.js';
import type { AutonomyGovernor } from './autonomy-governor.js';
import { BuildBlockedError, type BuildTarget, type IntentBuildService, type IntentBuildView } from './intent-build-service.js';
import { IntentNotConfirmedError, IntentNotFoundError, type IntentService } from './intent-service.js';
import type { Steward } from './steward.js';

/**
 * Most dev cases one architect run evaluates; each is a full Steward outcome
 * (up to three runs and their verification), so this bounds a run's time.
 */
export const ARCHITECT_MAX_EVAL_CASES = 25;
/** Longest capability name a build accepts. */
const MAX_CAPABILITY_NAME_CHARS = 200;

/** The steps of an architect run, in order. */
export type ArchitectStepName = 'plan' | 'build' | 'grants' | 'evaluate';

/**
 * How one step ended: `done` it did its work, `reused` it found its work
 * already done for the confirmed version, `waiting` it needs a person,
 * `failed` it could not finish, `cancelled` the caller stopped it.
 */
export type ArchitectStepOutcome = 'done' | 'reused' | 'waiting' | 'failed' | 'cancelled';

/** One step of an architect run and the decision record it left. */
export interface ArchitectStep {
  step: ArchitectStepName;
  outcome: ArchitectStepOutcome;
  detail: string;
  decisionId: string;
}

/** How one dev case fared when the Steward delivered it. */
export interface ArchitectCaseResult {
  caseId: string;
  status: 'delivered' | 'incomplete' | 'failed';
  costUsd: number;
  budgetUsd: number;
  reason: string;
  /** Ids of the criteria and non-goals the last attempt did not meet. */
  missing: string[];
  /** The runs of the agent the Steward made, to open them. */
  executionIds: string[];
}

/**
 * The build measured on its dev cases: each case delivered by the Steward
 * with every criterion and non-goal verified counts as passed. `passRate` is
 * over every selected case, so a case the cost cap or a failure left
 * unevaluated counts against it.
 */
export interface ArchitectEvaluation {
  datasetId: string;
  /** Dev cases the build has. */
  totalCases: number;
  /** Dev cases selected for this run, at most {@link ARCHITECT_MAX_EVAL_CASES}. */
  cases: number;
  evaluated: number;
  passed: number;
  passRate: number;
  costUsd: number;
  /** The intent's per-run budget times `cases`: the evaluation never starts a case past it. */
  capUsd: number;
  /** Why evaluation stopped before every selected case, or null. */
  stoppedReason: string | null;
  results: ArchitectCaseResult[];
}

/**
 * What an architect run did. `built`: built and evaluated. `awaiting-grants`:
 * built, but a person must decide its access requests before it is
 * evaluated. `failed`: a step could not finish. `cancelled`: the caller
 * stopped it.
 */
export interface ArchitectReport {
  intentId: string;
  intentSeq: number;
  status: 'built' | 'awaiting-grants' | 'failed' | 'cancelled';
  buildId: string | null;
  manifestHash: string | null;
  /** Access requests of the build still waiting for a person's decision. */
  pendingGrants: IntentGrantRequest[];
  evaluation: ArchitectEvaluation | null;
  steps: ArchitectStep[];
}

/** What the caller chooses for a first build: where it goes and what the new capability is called. */
export interface ArchitectRequest {
  /** Project of the intent's workspace to build into; needed only when nothing was built from the intent before. */
  projectId?: string;
  /** Name of a new capability; defaults to the intent's goal. */
  capabilityName?: string;
  signal?: AbortSignal;
}

/** An architect run of the intent is already under way. */
export class ArchitectBusyError extends Error {
  constructor() {
    super('the architect is already working on this intent; wait for it to finish');
    this.name = 'ArchitectBusyError';
  }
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
 */
export class ArchitectService {
  private readonly running = new Set<string>();

  constructor(private readonly deps: ArchitectServiceDeps) {}

  /**
   * Plan, build and evaluate the intent's confirmed version.
   *
   * @throws IntentNotFoundError when the organization has no such intent, or the project is not its workspace's.
   * @throws IntentNotConfirmedError when the intent has no confirmed version, or it changes during the run.
   * @throws ArchitectProjectRequiredError when a build is needed and no project was given.
   * @throws ArchitectBusyError when another architect run of the intent is under way.
   */
  async run(organizationId: string, intentId: string, userId: string, request: ArchitectRequest = {}): Promise<ArchitectReport> {
    const intent = this.deps.intents.get(organizationId, intentId);
    const seq = intent.confirmedSeq;
    if (seq === null) throw new IntentNotConfirmedError(null);
    const key = `${organizationId}:${intentId}`;
    if (this.running.has(key)) throw new ArchitectBusyError();
    this.running.add(key);
    try {
      return await new ArchitectRun(this.deps, organizationId, intentId, userId, seq, request).run();
    } finally {
      this.running.delete(key);
    }
  }
}

/** One run of the architect over one confirmed version; it records each step as it goes. */
class ArchitectRun {
  private readonly steps: ArchitectStep[] = [];
  private readonly signal: AbortSignal | undefined;
  /** What evaluation has spent so far, so a step that fails part way still records it. */
  private spentUsd = 0;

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
    const build = await this.attempt('build', () => Promise.resolve(this.build()));
    if (!build) return report('failed', null);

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
    if (build.devDatasetId === null) throw new StepFailedError('the build has no dev cases to evaluate it on');
    const all = this.deps.datasetCases(build.devDatasetId, this.organizationId);
    if (all === null) throw new IntentNotFoundError('dev dataset');
    if (all.length === 0) throw new StepFailedError('the build has no dev cases to evaluate it on');
    const selected = all.slice(0, ARCHITECT_MAX_EVAL_CASES);
    const perCase = spec.budget.maxCostUsdPerRun;
    const capUsd = perCase * selected.length;
    const results: ArchitectCaseResult[] = [];
    let spent = 0;
    let stoppedReason: string | null = null;
    let cancelled = false;

    for (const testCase of selected) {
      if (this.signal?.aborted) {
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
      const outcome = await this.deps.steward.deliver({
        organizationId: this.organizationId,
        manifestHash: build.manifestHash,
        inputs,
        spec: { criteria: spec.criteria, nonGoals: spec.nonGoals, budget: { ...spec.budget, maxCostUsdPerRun: budgetUsd } },
        userId: this.userId,
        ...(this.signal ? { signal: this.signal } : {}),
      });
      spent += outcome.costUsd;
      this.spentUsd = spent;
      if (this.signal?.aborted) {
        cancelled = true;
        break;
      }
      results.push({
        caseId: testCase.id, status: outcome.status, costUsd: outcome.costUsd, budgetUsd, reason: outcome.reason,
        missing: outcome.missing.map((verdict) => verdict.id), executionIds: outcome.attempts.map((attempt) => attempt.executionId),
      });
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
    let result: StepResult<T>;
    try {
      result = await work();
    } catch (error) {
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
    if (!this.signal?.aborted) return false;
    this.record(step, 'cancelled', 'cancelled before the step started', {});
    return true;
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
    this.steps.push({ step, outcome, detail, decisionId: decision.id });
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
