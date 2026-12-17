import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assessJudgeCalibration, passAtK, passHatK, usesModelJudge, type CalibrationPair, type CalibrationStatus, type EvalSuite, type EvalSuiteRun, type EvalSuiteRunStatus, type EvalSuiteTrialResult, type EvalSuiteVersion, type GraderSpec, type SuiteRunSubject } from '@promptsheon/shared';
import type { ToolCallRecord } from '../evaluation/evaluators.js';
import {
  BackgroundEvalRuns,
  cancelReason,
  mayCancel,
  EVAL_RUN_STOPPED_ERROR,
  EvalRunCancelForbiddenError,
  EvalRunResumeForbiddenError,
  stoppedByShutdown,
  type EvalRunCanceller,
} from './background-eval-runs.js';
import { RESULTS_PURGED_REASON } from './eval-run-resume.js';

/** A single externally supplied trial evaluated by a suite. */
export interface EvalTrial {
  caseId: string;
  output: string;
  transcript?: string;
  finalState?: Record<string, unknown>;
  toolCalls?: ToolCallRecord[];
  referenceTranscript?: string;
}

/**
 * A trial a suite run grades: given outright, or produced when the run
 * reaches it (by executing a case), stopping when `signal` aborts.
 */
export type TrialSource = EvalTrial | ((signal: AbortSignal) => Promise<EvalTrial>);

/** Input accepted by a suite run. */
export interface EvalSuiteRunInput {
  suiteVersionId?: string;
  /** Number of trials; when given it must equal the number supplied. */
  n?: number;
  /** Trials drawn per pass@k and pass^k estimate; at most the number of trials. */
  k?: number;
  /** The trials to grade; a run grades only what it is given. */
  trials: readonly TrialSource[];
  /**
   * The manifest the product executed to produce `trials`. Set only by the
   * product's own executor, never from a request, so a run with a subject is
   * evidence about that manifest.
   */
  subject?: SuiteRunSubject;
  /**
   * The dataset case behind each trial, in order, when the trials can be
   * produced again from them (an executed run). Recorded with the run, it
   * lets an interrupted run be resumed; set only by the product's executor.
   */
  plannedCaseIds?: readonly string[];
  /** The member who starts the run; only they or an admin may cancel it. Absent for the platform's own. */
  startedBy?: string;
}


/** Minimal grader result required by the suite use cases. */
export interface GraderResult {
  results: ReadonlyArray<{ evaluated?: boolean; reason?: string }>;
  weightedScore: number;
  passed: boolean;
  /** Hard graders whose failure vetoed the trial. */
  vetoedBy?: readonly string[];
}

/**
 * A suite passes when its mean score clears the threshold and no trial
 * failed a requirement: a hard grader vetoed it, or a grader could not
 * evaluate it. A high mean must not hide a decidable failure, and an
 * unscored rubric must not count towards a pass.
 */
export function suitePasses(graded: readonly Pick<GraderResult, 'weightedScore' | 'vetoedBy' | 'results'>[], threshold: number): boolean {
  if (graded.length === 0) return false;
  const mean = graded.reduce((total, result) => total + result.weightedScore, 0) / graded.length;
  return mean >= threshold && graded.every((result) =>
    (result.vetoedBy?.length ?? 0) === 0 && result.results.every((grader) => grader.evaluated !== false));
}

/**
 * Port for deterministic or provider-backed grader implementations. Graders
 * are created per organization, so a judge's calls are billed to it.
 */
export interface GraderFactory {
  /** Graders for `specs`, billed to `organizationId`; their judge calls stop, one in flight included, when `signal` aborts. */
  create(specs: GraderSpec[], organizationId: string, signal?: AbortSignal): { run(input: EvalTrial): Promise<GraderResult> };
}

/** Persistence port for tenant-aware suite and version lookup. */
export interface EvalSuiteStore {
  findByIdInOrg(id: string, organizationId: string): EvalSuite | null;
  findVersionInOrg(id: string, version: number, organizationId: string): EvalSuiteVersion | null;
  findVersionByIdInOrg(id: string, organizationId: string): EvalSuiteVersion | null;
  listForRepositoryInOrg(repositoryId: string, organizationId: string): EvalSuite[];
}

/** Port for placing borderline trials into human review. */
export interface HumanReviewQueue {
  enqueue(caseId: string, suiteId: string, suiteRunId: string | null): unknown;
}

/** Human labels of a suite's trials, paired with the suite's verdicts. */
export interface JudgeCalibrationSource {
  labelledTrialsInOrg(suiteId: string, organizationId: string): CalibrationPair[];
}

/**
 * Durable persistence port for suite runs and per-trial grader results. Each
 * way a run ends applies only to a run still running and reports whether it
 * did, so a cancel and the run's own end never overwrite each other. Writes
 * that name an `attempt` apply only while that attempt owns the run, so a
 * server still working on an attempt a resume replaced changes nothing.
 */
export interface EvalSuiteRunStore {
  createRun(input: {
    id: string;
    suiteId: string;
    suiteVersionId: string;
    n: number;
    k: number;
    startedAt: string;
    subject?: SuiteRunSubject;
    startedBy?: string | null;
    plannedCaseIds?: readonly string[];
    /** The trials a caller supplied, kept until the run ends for good so an interrupted run can be resumed. */
    suppliedTrials?: ReadonlyArray<Record<string, unknown>>;
  }): void;
  /** Records a graded trial; false when the run no longer runs under `attempt`. */
  addTrialResult(input: {
    runId: string;
    attempt?: number;
    seq: number;
    caseId: string;
    passed: boolean;
    weightedScore: number;
    trial: Record<string, unknown>;
    graderResult: Record<string, unknown>;
  }): boolean;
  finishRun(input: { id: string; attempt?: number; passAtK: number; passHatK: number; rawScore: number; passed: boolean; borderlineCount: number; finishedAt: string }): boolean;
  failRun(id: string, error: string, attempt?: number): boolean;
  cancelRun(id: string, reason: string): boolean;
  interruptRun(id: string, error: string, attempt?: number): boolean;
  /** Refreshes the run's heartbeat; false once it no longer runs under `attempt`. */
  heartbeatRun(id: string, attempt?: number): boolean;
  /** Whether the run still runs under `attempt`, read without writing. */
  isRunRunning(id: string, attempt?: number): boolean;
  findRunInOrg(id: string, organizationId: string): EvalSuiteRun | null;
  /** Takes an interrupted run back to running as its next attempt; that attempt, or null when it is not interrupted. */
  resumeRun(id: string): number | null;
  /** The dataset case of each of the run's trials, in order; null when they cannot be produced again. */
  plannedCaseIds(id: string): string[] | null;
  /** The trials a caller supplied to the organization's run, in order, while it keeps them; else null. */
  suppliedTrialsInOrg(id: string, organizationId: string): Array<Record<string, unknown>> | null;
  /** The run's graded trials, in order. */
  listTrialResults(runId: string): EvalSuiteTrialResult[];
}


/** A graded suite run: its scores and each trial's grader result. */
export interface EvalSuiteRunOutcome {
  runId: string;
  suiteId: string;
  suiteVersionId: string;
  passThreshold: number;
  passAtK: number;
  passHatK: number;
  rawScore: number;
  passed: boolean;
  borderlineCount: number;
  gradedAt: string;
  results: Array<{ trial: EvalTrial; result: GraderResult }>;
}

/**
 * How a started suite run ended: `success` with its outcome, `failed` when a
 * trial could not be produced or graded, or `stopped` when it was cancelled
 * or its server stopped, with the status recorded.
 */
export type EvalSuiteRunEnd =
  | { kind: 'success'; value: EvalSuiteRunOutcome }
  | { kind: 'failed'; runId: string; error: string }
  | { kind: 'stopped'; runId: string; status: EvalSuiteRunStatus };

/** Why a suite run could not start. */
export type EvalSuiteRunRefusal = { kind: 'suite-not-found' } | { kind: 'version-not-found' };

/** A suite run started in the background, or why it did not start. `done` never rejects. */
export type EvalSuiteRunStart =
  | EvalSuiteRunRefusal
  | { kind: 'started'; runId: string; done: Promise<EvalSuiteRunEnd> };

/** Outcome of running a suite to its end, or why it did not start. */
export type EvalSuiteRunResult = EvalSuiteRunRefusal | EvalSuiteRunEnd;

/** What an interrupted run still has to grade: the dataset cases left, in order, of its subject. */
export interface SuiteRunRemainder {
  subject: SuiteRunSubject;
  caseIds: readonly string[];
}

/** The trials of a {@link SuiteRunRemainder}, or why they can no longer be produced. */
export type RemainingTrials = { kind: 'trials'; trials: readonly TrialSource[] } | { kind: 'unavailable'; reason: string };

/**
 * A resumed suite run working in the background again, or why it was not
 * resumed: no such run of the suite, a run that is not interrupted (returned
 * as it is), one whose graded trials the retention sweep deleted (resumed,
 * it would grade, and charge, every trial again), or one that cannot be
 * resumed soundly otherwise (`reason` says why).
 */
export type EvalSuiteRunResume =
  | { kind: 'run-not-found' }
  | { kind: 'not-interrupted'; run: EvalSuiteRun }
  | { kind: 'results-purged'; reason: string }
  | { kind: 'not-resumable'; reason: string }
  | { kind: 'started'; runId: string; done: Promise<EvalSuiteRunEnd> };

/**
 * Result of the evaluation gate over a set of suites: overall pass, aggregate score, any
 * regressions and the per-suite results.
 */
export interface EvalGateSummary {
  ok: boolean;
  score: number;
  regressions: EvalGateSuiteSummary[];
  suites: EvalGateSuiteSummary[];
}

/** One suite's part in a gate. */
export interface EvalGateSuiteSummary {
  suiteId: string;
  suiteName: string;
  ok: boolean;
  rawScore: number;
  threshold: number;
  /** How far its model judge is trusted, when it grades with one; an uncalibrated judge fails the suite. */
  judgeCalibration?: CalibrationStatus;
}

function serializeTrial(trial: EvalTrial): Record<string, unknown> {
  return {
    caseId: trial.caseId,
    output: trial.output,
    ...(trial.transcript === undefined ? {} : { transcript: trial.transcript }),
    ...(trial.finalState === undefined ? {} : { finalState: trial.finalState }),
    ...(trial.toolCalls === undefined ? {} : { toolCalls: trial.toolCalls }),
    ...(trial.referenceTranscript === undefined ? {} : { referenceTranscript: trial.referenceTranscript }),
  };
}

function serializeGraderResult(result: GraderResult): Record<string, unknown> {
  return {
    results: result.results,
    weightedScore: result.weightedScore,
    passed: result.passed,
    // Kept so a resumed run decides its pass on the vetoes of the trials it did not grade again.
    vetoedBy: result.vetoedBy ?? [],
  };
}

const StoredTrialSchema = z.object({
  caseId: z.string(),
  output: z.string(),
  transcript: z.string().optional(),
  finalState: z.record(z.string(), z.unknown()).optional(),
  toolCalls: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()), result: z.unknown().optional() })).optional(),
  referenceTranscript: z.string().optional(),
});

const StoredGraderResultSchema = z.object({
  results: z.array(z.object({ evaluated: z.boolean().optional() }).catchall(z.unknown())),
  weightedScore: z.number(),
  passed: z.boolean(),
  // Required: a stored result without its vetoes could pass a trial a hard grader failed.
  vetoedBy: z.array(z.string()),
});

/** A trial as stored (by {@link serializeTrial}), read back. @throws when it lacks what a trial needs. */
function storedTrial(stored: Record<string, unknown>): EvalTrial {
  const trial = StoredTrialSchema.parse(stored);
  return {
    caseId: trial.caseId,
    output: trial.output,
    ...(trial.transcript === undefined ? {} : { transcript: trial.transcript }),
    ...(trial.finalState === undefined ? {} : { finalState: trial.finalState }),
    ...(trial.toolCalls === undefined
      ? {}
      : { toolCalls: trial.toolCalls.map(({ tool, args, result: callResult }) => (callResult === undefined ? { tool, args } : { tool, args, result: callResult })) }),
    ...(trial.referenceTranscript === undefined ? {} : { referenceTranscript: trial.referenceTranscript }),
  };
}

/** A graded trial as stored, read back so a resumed run scores over every trial of the run. */
function storedGradedTrial(stored: EvalSuiteTrialResult): { trial: EvalTrial; result: GraderResult } {
  const trial = storedTrial(stored.trial);
  const result = StoredGraderResultSchema.parse(stored.graderResult);
  return {
    trial,
    result: {
      results: result.results.map(({ evaluated, ...rest }) => (evaluated === undefined ? rest : { ...rest, evaluated })),
      weightedScore: result.weightedScore,
      passed: result.passed,
      vetoedBy: result.vetoedBy,
    },
  };
}

/** One suite run to grade: what it grades, the trials it already graded (when resumed) and the attempt that owns it. */
interface GradingRun {
  runId: string;
  suite: EvalSuite;
  version: EvalSuiteVersion;
  organizationId: string;
  /** Trials graded by earlier attempts, in order; the remaining trials follow them. */
  graded: ReadonlyArray<{ trial: EvalTrial; result: GraderResult }>;
  trials: readonly TrialSource[];
  n: number;
  k: number;
  attempt: number;
}

/** The attempt a new run starts as; each resume makes the next. */
const FIRST_ATTEMPT = 1;

/**
 * Most bytes of caller-supplied trials a run keeps for a resume: the server's
 * request body limit, so a run started over HTTP keeps every trial it was
 * given. A run given more (only possible in-process) keeps none, and cannot
 * be resumed.
 */
export const MAX_KEPT_SUPPLIED_TRIALS_BYTES = 2 * 1024 * 1024;

/** Why a run whose trials were supplied, but not kept, cannot be resumed. */
const SUPPLIED_TRIALS_NOT_KEPT = 'the trials supplied by its caller were not kept, so the ones it had not graded are gone; start a new run';

/**
 * The trials a caller supplied to a run, serialized to be kept for a resume,
 * or undefined when they are not to be kept: the run plans dataset cases
 * instead, some trial is produced only when reached, or they are too large.
 */
function keptSuppliedTrials(input: EvalSuiteRunInput): Array<Record<string, unknown>> | undefined {
  if (input.plannedCaseIds) return undefined;
  const supplied: EvalTrial[] = [];
  for (const source of input.trials) {
    if (typeof source === 'function') return undefined;
    supplied.push(source);
  }
  const serialized = supplied.map(serializeTrial);
  return Buffer.byteLength(JSON.stringify(serialized)) <= MAX_KEPT_SUPPLIED_TRIALS_BYTES ? serialized : undefined;
}

/** The key a suite run works under in {@link BackgroundEvalRuns}. */
function suiteRunKey(runId: string): string {
  return `suite-run:${runId}`;
}

/**
 * Coordinates suite version selection, grading, scoring, and review routing.
 * Runs grade in the background (`background`), recorded trial by trial, so
 * a run outlives the request that started it and can be cancelled.
 */
export class EvalSuiteService {
  constructor(
    private readonly store: EvalSuiteStore,
    private readonly graders: GraderFactory,
    private readonly reviews: HumanReviewQueue,
    private readonly runStore?: EvalSuiteRunStore,
    private readonly calibration?: JudgeCalibrationSource,
    private readonly background: BackgroundEvalRuns = new BackgroundEvalRuns(),
  ) {}

  /**
   * How far the suite's model judge is trusted, or null when its graders
   * need no judge. With no labels to measure against it is `insufficient`.
   */
  judgeCalibrationOf(suiteId: string, graders: ReadonlyArray<{ kind: string }>, organizationId: string): CalibrationStatus | null {
    if (!usesModelJudge(graders)) return null;
    return assessJudgeCalibration(this.calibration?.labelledTrialsInOrg(suiteId, organizationId) ?? []).status;
  }

  /** Runs the suite and waits for its end; see {@link start}. */
  async run(suiteId: string, organizationId: string, input: EvalSuiteRunInput): Promise<EvalSuiteRunResult> {
    const started = this.start(suiteId, organizationId, input);
    return started.kind === 'started' ? started.done : started;
  }

  /**
   * Records a run of the suite's chosen version (its current one by default)
   * and grades its trials in the background, one at a time, saving each as it
   * is graded so the run's progress can be read. Borderline trials are queued
   * for review once the run completes.
   *
   * @throws EvalRunCapacityError when the organization has too many runs working.
   * @throws EvalRunsStoppingError while the server shuts down.
   */
  start(suiteId: string, organizationId: string, input: EvalSuiteRunInput): EvalSuiteRunStart {
    const suite = this.store.findByIdInOrg(suiteId, organizationId);
    if (!suite) return { kind: 'suite-not-found' };

    const version = input.suiteVersionId
      ? this.store.findVersionByIdInOrg(input.suiteVersionId, organizationId)
      : this.store.findVersionInOrg(suiteId, suite.currentVersion, organizationId);
    if (!version) return { kind: 'version-not-found' };

    if (input.plannedCaseIds && input.plannedCaseIds.length !== input.trials.length) {
      throw new Error(`a run plans one case per trial: ${input.plannedCaseIds.length} cases for ${input.trials.length} trials`);
    }
    const runId = `run-${randomUUID()}`;
    // The estimates are over the trials actually graded, never a caller-claimed count.
    const n = input.trials.length;
    const k = input.k ?? 1;
    const suppliedTrials = keptSuppliedTrials(input);
    this.background.claim(suiteRunKey(runId), organizationId, () => this.runStore?.createRun({
      id: runId,
      suiteId: suite.id,
      suiteVersionId: version.id,
      n,
      k,
      startedAt: new Date().toISOString(),
      ...(input.subject ? { subject: input.subject } : {}),
      startedBy: input.startedBy ?? null,
      ...(input.plannedCaseIds ? { plannedCaseIds: input.plannedCaseIds } : {}),
      ...(suppliedTrials ? { suppliedTrials } : {}),
    }));
    const done = this.launch({ runId, suite, version, organizationId, graded: [], trials: input.trials, n, k, attempt: FIRST_ATTEMPT });
    return { kind: 'started', runId, done };
  }

  /**
   * Resumes the organization's interrupted suite run, for the member who
   * started it or an admin, from the trials it graded: those are kept as
   * graded, and only the trials left are graded, as the run's next attempt,
   * so the resumed run scores exactly the trials the run planned. The trials
   * left are the ones its caller supplied, kept with the run, or, for a run
   * that recorded the dataset case of each trial, produced again from the
   * same cases by `remainingTrials`. A run that kept neither (it started
   * before supplied trials were kept, or was given more than
   * {@link MAX_KEPT_SUPPLIED_TRIALS_BYTES}) is `not-resumable`; so is an
   * executed run when `remainingTrials` is not given, or whose cases or
   * manifest are gone.
   *
   * @throws EvalRunResumeForbiddenError when `resumer` may not resume it.
   * @throws EvalRunCapacityError, EvalRunsStoppingError or EvalRunAlreadyActiveError as {@link start}.
   */
  async resume(
    organizationId: string,
    suiteId: string,
    runId: string,
    resumer: EvalRunCanceller,
    remainingTrials?: (remainder: SuiteRunRemainder) => Promise<RemainingTrials>,
  ): Promise<EvalSuiteRunResume> {
    const store = this.runStore;
    const run = store?.findRunInOrg(runId, organizationId) ?? null;
    if (!store || !run || run.suiteId !== suiteId) return { kind: 'run-not-found' };
    if (run.status !== 'interrupted') return { kind: 'not-interrupted', run };
    if (!mayCancel(resumer, run.startedBy)) throw new EvalRunResumeForbiddenError(runId);
    if (run.resultsPurgedAt !== undefined) return { kind: 'results-purged', reason: RESULTS_PURGED_REASON };

    const plannedCaseIds = store.plannedCaseIds(runId);
    const subject = plannedCaseIds && run.subjectHash !== null && run.datasetId !== null
      ? { hash: run.subjectHash, datasetId: run.datasetId }
      : null;
    let supplied: EvalTrial[] | null = null;
    if (!subject) {
      const kept = store.suppliedTrialsInOrg(runId, organizationId);
      if (!kept) return { kind: 'not-resumable', reason: SUPPLIED_TRIALS_NOT_KEPT };
      try {
        supplied = kept.map(storedTrial);
      } catch {
        return { kind: 'not-resumable', reason: 'the trials supplied by its caller were kept without everything needed to grade them' };
      }
    }
    const planned = supplied ? supplied.map((trial) => trial.caseId) : plannedCaseIds ?? [];
    const graded = store.listTrialResults(runId);
    // Earlier attempts graded the planned trials in order; anything else is not this run's plan.
    if (graded.length > planned.length || graded.some((trial, index) => trial.seq !== index || trial.caseId !== planned[index])) {
      return { kind: 'not-resumable', reason: supplied ? 'the trials the run graded do not follow the trials it was given' : 'the trials the run graded do not follow its planned cases' };
    }
    const suite = this.store.findByIdInOrg(suiteId, organizationId);
    const version = this.store.findVersionByIdInOrg(run.suiteVersionId, organizationId);
    if (!suite || !version) return { kind: 'not-resumable', reason: 'the suite version the run graded with no longer exists' };
    let gradedTrials: Array<{ trial: EvalTrial; result: GraderResult }>;
    try {
      gradedTrials = graded.map(storedGradedTrial);
    } catch {
      return { kind: 'not-resumable', reason: 'the trials the run graded were recorded without everything needed to score them again' };
    }
    let remaining: RemainingTrials;
    if (supplied) {
      remaining = { kind: 'trials', trials: supplied.slice(graded.length) };
    } else if (!subject || !remainingTrials) {
      return { kind: 'not-resumable', reason: 'the cases the run executed cannot be executed again here' };
    } else {
      remaining = await remainingTrials({ subject, caseIds: planned.slice(graded.length) });
    }
    if (remaining.kind === 'unavailable') return { kind: 'not-resumable', reason: remaining.reason };

    const attempt = this.background.claim(suiteRunKey(runId), organizationId, () => store.resumeRun(runId));
    if (attempt === null) {
      // Another request resumed or ended it first, or the retention sweep deleted what it graded since it was read.
      const current = store.findRunInOrg(runId, organizationId);
      if (current?.status === 'interrupted' && current.resultsPurgedAt !== undefined) return { kind: 'results-purged', reason: RESULTS_PURGED_REASON };
      return current ? { kind: 'not-interrupted', run: current } : { kind: 'run-not-found' };
    }
    const done = this.launch({
      runId, suite, version, organizationId, graded: gradedTrials, trials: remaining.trials, n: run.n, k: run.k, attempt,
    });
    return { kind: 'started', runId, done };
  }

  /** Grades a run its caller just recorded with {@link BackgroundEvalRuns.claim}, beating as its attempt. */
  private launch(run: GradingRun): Promise<EvalSuiteRunEnd> {
    return this.background.launch({
      key: suiteRunKey(run.runId),
      organizationId: run.organizationId,
      heartbeat: () => this.runStore?.heartbeatRun(run.runId, run.attempt) ?? true,
      running: () => this.runStore?.isRunRunning(run.runId, run.attempt) ?? true,
      work: (signal) => this.grade(run, signal),
    });
  }

  /**
   * Cancels the organization's suite run, for the member who started it or
   * an admin: it ends `cancelled` now, and stops at its next trial on
   * whichever server grades it. A run already ended is returned as it is;
   * null when the organization has no such run.
   *
   * @throws EvalRunCancelForbiddenError when `canceller` may not cancel it.
   */
  cancel(organizationId: string, runId: string, canceller: EvalRunCanceller): EvalSuiteRun | null {
    const run = this.runStore?.findRunInOrg(runId, organizationId) ?? null;
    if (!run || run.status !== 'running') return run;
    if (!mayCancel(canceller, run.startedBy)) throw new EvalRunCancelForbiddenError(runId);
    this.runStore?.cancelRun(runId, cancelReason(canceller));
    this.background.abort(suiteRunKey(runId));
    return this.runStore?.findRunInOrg(runId, organizationId) ?? null;
  }

  private async grade(run: GradingRun, signal: AbortSignal): Promise<EvalSuiteRunEnd> {
    const { runId, suite, version, attempt } = run;
    // Judges stop with the run: a cancel aborts a judge call in flight rather than waiting for it.
    const runner = this.graders.create(version.graderConfig, run.organizationId, signal);
    const results: Array<{ trial: EvalTrial; result: GraderResult }> = [...run.graded];
    try {
      // Trials are graded one at a time so a suite's judge calls do not burst the provider.
      for (const source of run.trials) {
        signal.throwIfAborted();
        const trial = typeof source === 'function' ? await source(signal) : source;
        signal.throwIfAborted();
        const result = await runner.run(trial);
        // A trial graded after the run was stopped is not recorded: the run ended before it.
        signal.throwIfAborted();
        const recorded = this.runStore?.addTrialResult({
          runId,
          attempt,
          seq: results.length,
          caseId: trial.caseId,
          passed: result.passed,
          weightedScore: result.weightedScore,
          trial: serializeTrial(trial),
          graderResult: serializeGraderResult(result),
        }) ?? true;
        // Ended, or resumed by a later attempt, since the last heartbeat: this attempt stops here.
        if (!recorded) return this.stopped(run, signal);
        results.push({ trial, result });
      }
    } catch (error) {
      if (signal.aborted) return this.stopped(run, signal);
      const message = error instanceof Error ? error.message : 'grader failed';
      this.runStore?.failRun(runId, message, attempt);
      return { kind: 'failed', runId, error: message };
    }
    const successes = results.filter(({ result }) => result.passed).length;
    const rawScore = results.reduce((total, { result }) => total + result.weightedScore, 0) / Math.max(1, results.length);
    const borderline = results.filter(
      ({ result }) => Math.abs(result.weightedScore - version.passThreshold) <= version.borderlineBand && !result.passed,
    );
    const passAtKValue = passAtK(run.n, run.k, successes);
    const passHatKValue = passHatK(run.n, run.k, successes);
    const passed = suitePasses(results.map(({ result }) => result), version.passThreshold);
    const finished = this.runStore?.finishRun({
      id: runId,
      attempt,
      passAtK: passAtKValue,
      passHatK: passHatKValue,
      rawScore,
      passed,
      borderlineCount: borderline.length,
      finishedAt: new Date().toISOString(),
    }) ?? true;
    // Cancelled between its last trial and its end: the cancel stands.
    if (!finished) return this.stopped(run, signal);
    for (const { trial, result } of results) {
      if (Math.abs(result.weightedScore - version.passThreshold) <= version.borderlineBand) {
        this.reviews.enqueue(trial.caseId, suite.id, runId);
      }
    }

    return {
      kind: 'success',
      value: {
        runId,
        suiteId: suite.id,
        suiteVersionId: version.id,
        passThreshold: version.passThreshold,
        passAtK: passAtKValue,
        passHatK: passHatKValue,
        rawScore,
        passed,
        borderlineCount: borderline.length,
        gradedAt: new Date().toISOString(),
        results,
      },
    };
  }

  /** Records why a run stopped short, unless someone already ended it, and reports its end. */
  private stopped(run: Pick<GradingRun, 'organizationId' | 'runId' | 'attempt'>, signal: AbortSignal): EvalSuiteRunEnd {
    if (stoppedByShutdown(signal)) this.runStore?.interruptRun(run.runId, EVAL_RUN_STOPPED_ERROR, run.attempt);
    const status = this.runStore?.findRunInOrg(run.runId, run.organizationId)?.status;
    return { kind: 'stopped', runId: run.runId, status: status ?? (stoppedByShutdown(signal) ? 'interrupted' : 'cancelled') };
  }

  /**
   * Grades the trials against every suite of the repository, each at the
   * threshold stored with its current version. The gate passes only when
   * there is a suite and every suite passes; a suite whose current version
   * cannot be found counts as a regression with score 0, and the gate's
   * score is its weakest suite's.
   */
  async gate(repositoryId: string, organizationId: string, trials: EvalTrial[]): Promise<EvalGateSummary> {
    const suites = this.store.listForRepositoryInOrg(repositoryId, organizationId);
    const summaries: EvalGateSummary['suites'] = [];
    for (const suite of suites) {
      const version = this.store.findVersionInOrg(suite.id, suite.currentVersion, organizationId);
      // A suite that cannot be graded must block the gate, not drop out of it.
      if (!version) {
        summaries.push({ suiteId: suite.id, suiteName: suite.name, ok: false, rawScore: 0, threshold: suite.passThreshold });
        continue;
      }
      const runner = this.graders.create(version.graderConfig, organizationId);
      const graded: GraderResult[] = [];
      for (const trial of trials) graded.push(await runner.run(trial));
      const rawScore = graded.reduce((total, result) => total + result.weightedScore, 0) / Math.max(1, graded.length);
      // A model judge not yet shown to agree with people cannot pass anything on its own word.
      const judgeCalibration = this.judgeCalibrationOf(suite.id, version.graderConfig, organizationId);
      const trusted = judgeCalibration === null || judgeCalibration === 'calibrated';
      summaries.push({
        suiteId: suite.id,
        suiteName: suite.name,
        ok: trusted && suitePasses(graded, version.passThreshold),
        rawScore,
        threshold: version.passThreshold,
        ...(judgeCalibration === null ? {} : { judgeCalibration }),
      });
    }
    return {
      ok: summaries.length > 0 && summaries.every((summary) => summary.ok),
      // The gate is as strong as its weakest suite; with none it has nothing to vouch for.
      score: summaries.length === 0 ? 0 : Math.min(...summaries.map((summary) => summary.rawScore)),
      regressions: summaries.filter((summary) => !summary.ok),
      suites: summaries,
    };
  }
}
