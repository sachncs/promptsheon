import { randomUUID } from 'node:crypto';
import { ManifestSchema, type DatasetCase, type Dataset, type EvalResult, type EvalRun, type Manifest, type Release } from '@promptsheon/shared';
import { actualFromTrace, type ActualOutput, type CaseResult } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';
import { computeManifestHashFromJson } from '../repos/manifest.js';
import { continuedTally, currentRemainderOf, RESULTS_PURGED_REASON, type CurrentEvalRunRemainder, type EvalRunRemainder } from './eval-run-resume.js';
import {
  BackgroundEvalRuns,
  EVAL_RUN_STALE_AFTER_MS,
  EVAL_RUN_STOPPED_ERROR,
  EvalRunAlreadyActiveError,
  stoppedByShutdown,
} from './background-eval-runs.js';
import type { PreconditionCheck } from './precondition-gate.js';

/** Scorer used when the manifest declares none; needs no judge model. */
const DEFAULT_SCORER = 'deterministic';

/**
 * The scorer a release is judged by: its manifest's primary scorer, else its
 * first scorer, else the deterministic exact match. A manifest that lists
 * several scorers is scored by all of them (see `EvaluationAgent.runEval`).
 */
export function releaseScorerOf(manifest: Manifest): string {
  return manifest.evaluation.primaryScorer ?? manifest.evaluation.scorers[0] ?? DEFAULT_SCORER;
}

/** Why a finished run with no recorded plan no longer says which cases it covered. */
const FINISHED_RESULTS_PURGED_REASON = 'the retention sweep deleted the results it recorded, so which cases it scored is no longer known';

/**
 * Raised when a release cannot be evaluated until an operator fixes its setup.
 * `costUsd` is what its executions spent before it failed (0 when nothing ran).
 */
export class ReleaseEvaluationMisconfiguredError extends Error {
  constructor(message: string, readonly costUsd = 0) {
    super(message);
    this.name = 'ReleaseEvaluationMisconfiguredError';
  }
}

/** Reads and writes the release and dataset rows an evaluation needs, scoped to an organization; satisfied by `EvalRepo`. */
export interface ReleaseEvaluationStore {
  findReleaseInOrg(releaseId: string, organizationId: string): Release | null;
  findDatasetsForCapabilityInOrg(capabilityId: string, organizationId: string): Dataset[];
  findCases(datasetId: string): DatasetCase[];
  /**
   * Records a running release run per dataset, or returns null when the
   * release has a release run a live server is still working on.
   */
  startReleaseRuns(
    data: {
      releaseId: string;
      datasetIds: readonly string[];
      scorer: string;
      startedBy: string | null;
      staleBefore: string;
      /** Per dataset, the cases its run scores, in order, so the run can be continued once interrupted. */
      plannedCaseIds?: Readonly<Record<string, readonly string[]>>;
      /** Why the evaluation starts afresh instead of continuing the release's interrupted one; kept on each run. */
      freshStartReason?: string;
    },
    organizationId: string,
  ): EvalRun[] | null;
  /** Records a running run's end; null when it had already ended (cancelled). */
  updateRun(id: string, data: Pick<EvalRun, 'score' | 'passed' | 'failed' | 'total' | 'status'>): EvalRun | null;
  addResult(data: { runId: string; caseId: string | null; seq: number; passed: boolean; actual: string; error: string; latencyMs: number }): unknown;
  /** Ends the running runs among `ids` as `status`, recording why. */
  endRuns(ids: readonly string[], status: 'cancelled' | 'interrupted', error: string): unknown;
  /** Refreshes the heartbeat of the running runs among `ids`; false when none still runs. */
  heartbeatRuns(ids: readonly string[]): boolean;
  /**
   * Whether any of the runs among `ids` still runs, read without writing.
   * Without it, a cancel recorded on another server is noticed only at the
   * next heartbeat.
   */
  anyRunRunning?(ids: readonly string[]): boolean;
}

/**
 * Reads an interrupted release evaluation and continues it; satisfied by
 * `EvalRepo`. Without it, an interrupted evaluation is started again.
 */
export interface ReleaseEvaluationResumeStore {
  /** The current runs of the release's most recent evaluation; empty when there is none to continue. */
  latestReleaseEvaluationInOrg(releaseId: string, organizationId: string): EvalRun[];
  /** The cases a run scores, in order; null when it did not record them. */
  plannedCaseIds(runId: string): string[] | null;
  /** The results a run recorded. */
  findResultsByRunId(runId: string): Array<Pick<EvalResult, 'caseId' | 'passed'>>;
  /**
   * Continues the interrupted release runs `runIds` as new running runs, each
   * with its results copied, in the order given, and planning the cases
   * `plannedCaseIds` names for it (its own plan when absent); null when a
   * server is still working on the release, or any of them was already
   * continued, is no longer interrupted or lost its results to retention.
   */
  resumeReleaseRuns(
    data: {
      releaseId: string;
      runIds: readonly string[];
      startedBy: string | null;
      staleBefore: string;
      plannedCaseIds?: Readonly<Record<string, readonly string[]>>;
    },
    organizationId: string,
  ): EvalRun[] | null;
}

/** Scores dataset cases; satisfied by `EvaluationAgent`, and by `SuiteCaseGrader` for a suite's dataset runs. */
export interface ReleaseCaseScorer {
  listEvaluators(): string[];
  runEval(
    evalRun: EvalRun,
    cases: DatasetCase[],
    getActual: (inputs: Record<string, unknown>) => Promise<ActualOutput>,
    onProgress?: (completed: number, total: number) => void,
    manifest?: Manifest,
    onCaseResult?: (result: CaseResult) => void,
    signal?: AbortSignal,
  ): Promise<EvalRun>;
}

/**
 * The scorer for one organization's release evaluations, whose judge model
 * calls are billed to that organization (`EvaluationAgent.billedTo`) and
 * reported to `onSpent` as each is booked, so an evaluation's cost includes
 * its judges.
 */
export type ReleaseScorerFor = (organizationId: string, onSpent: (costUsd: number) => void, signal?: AbortSignal) => ReleaseCaseScorer;

/** Runs a manifest in-process; satisfied by `ManifestGraphExecutor`. */
export interface ReleaseManifestExecutor {
  execute(manifestHash: string, manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace>;
}

/**
 * Outcome of one evaluation request: the runs it recorded and what it spent,
 * the release's executions and its judge model calls together, or why it did
 * not start.
 * `stopped` is an evaluation cancelled or cut short by shutdown: its `runs`
 * are the datasets it finished before, the rest ended `cancelled` or
 * `interrupted`. An evaluation that continued an interrupted one reports only
 * the runs it continued, and only what it spent itself.
 */
export type ReleaseEvaluationOutcome =
  | { kind: 'completed'; runs: EvalRun[]; costUsd: number }
  | { kind: 'stopped'; runs: EvalRun[]; costUsd: number }
  | { kind: 'already_running' }
  | ReleaseEvaluationAlreadyEnded;

/**
 * The cut-short evaluation a request set out to continue was continued by
 * another request (another server) in the meantime, and that has already
 * ended: `runs` are the release's latest evaluation as it ended. Nothing ran
 * and nothing was spent for this request.
 */
export interface ReleaseEvaluationAlreadyEnded {
  kind: 'already_ended';
  runs: EvalRun[];
}

/**
 * A started evaluation, with the run it recorded for each dataset, whose
 * cases run in the background; or why it did not start. `freshStartReason`
 * says why an evaluation started afresh although the release's latest one
 * was cut short (so its cases are executed, and charged, again); absent when
 * it continued that one, or there was none to continue.
 */
export type ReleaseEvaluationStart =
  | { kind: 'started'; runs: EvalRun[]; done: Promise<ReleaseEvaluationOutcome>; freshStartReason?: string }
  | { kind: 'already_running' }
  | ReleaseEvaluationAlreadyEnded;

/** The key a release's evaluation works under in {@link BackgroundEvalRuns}. */
export function releaseEvaluationKey(releaseId: string): string {
  return `release-evaluation:${releaseId}`;
}

/** The key a suite's dataset run works under in {@link BackgroundEvalRuns}; one per suite at a time. */
export function suiteEvaluationKey(suiteId: string): string {
  return `suite-evaluation:${suiteId}`;
}

/** Records a suite's dataset runs; satisfied by `EvalRepo`. */
export interface SuiteEvaluationStore {
  /**
   * Records a running suite run per dataset, as one evaluation, or returns
   * null when the suite has a suite run a live server is still working on.
   */
  startSuiteRuns(
    data: {
      releaseId: string;
      suiteId: string;
      suiteVersionId: string;
      datasetIds: readonly string[];
      scorer: string;
      startedBy: string | null;
      staleBefore: string;
      plannedCaseIds: Readonly<Record<string, readonly string[]>>;
    },
    organizationId: string,
  ): EvalRun[] | null;
}

/** Grades one dataset's cases as they execute; the part of {@link ReleaseCaseScorer} an evaluation uses. */
export type DatasetCaseScorer = Pick<ReleaseCaseScorer, 'runEval'>;

/** A suite's dataset run: the release to execute, the datasets to run it on, and the suite's graders. */
export interface SuiteEvaluationRequest {
  releaseId: string;
  suiteId: string;
  suiteVersionId: string;
  /** Recorded as each run's scorer, naming the suite version that graded it. */
  scorer: string;
  datasetIds: readonly string[];
  /** The suite's graders for one run; their judge calls stop when `signal` aborts. */
  gradersFor: (signal: AbortSignal) => DatasetCaseScorer;
  /** The member who starts it; only they or an admin may cancel it. */
  startedBy?: string;
}

/** A started suite dataset run, with the run recorded for each dataset; or `already_running` while the suite runs. */
export type SuiteEvaluationStart =
  | { kind: 'started'; runs: EvalRun[]; done: Promise<ReleaseEvaluationOutcome> }
  | { kind: 'already_running' };

/** A dataset of the release's capability to evaluate, with its cases. */
interface PlannedDataset {
  dataset: Dataset;
  cases: DatasetCase[];
}

/** A dataset to score: its cases to run, and when its run continues an interrupted one, what that had scored. */
interface DatasetStep extends PlannedDataset {
  run: EvalRun;
  prior?: Pick<EvalRunRemainder, 'passed' | 'total'>;
}

/** An interrupted run of the release's latest evaluation, to continue from its remainder. */
interface ContinuedDataset {
  dataset: Dataset;
  run: EvalRun;
  remainder: CurrentEvalRunRemainder;
}

/**
 * The release's latest evaluation to continue, or why a new one starts: with
 * no `reason` when there was nothing to continue (it was not cut short).
 */
type Continuation =
  | { kind: 'continue'; datasets: ContinuedDataset[] }
  | { kind: 'fresh'; reason?: string };

/**
 * How many times one request claims the release before it answers
 * `already_running`. A claim that continues an interrupted evaluation can be
 * refused because the evaluation changed since it was read (another server
 * continued it, or the retention sweep purged it); the request reads it again
 * and claims what it finds. Each further refusal means another server won a
 * further race, so a small bound suffices.
 */
const MAX_CLAIMS = 3;

/** Statuses every run of an evaluation that can be continued has: it scored its dataset, or was cut short. */
const CONTINUABLE_STATUSES: ReadonlySet<EvalRun['status']> = new Set(['passed', 'failed', 'interrupted']);

/**
 * Evaluates a release by executing its own manifest once per dataset case and scoring the outputs.
 *
 * Executions run in-process with the release's organization so cost caps and the ledger apply.
 * One `EvalRun` is recorded per dataset of the release's capability, exactly as the eval route
 * records an externally produced run, so the release gate and the canary monitor see it. At most
 * one evaluation per release runs at a time, across every server: its runs are recorded, all
 * running, before any case runs, and keep a heartbeat while it works (see `BackgroundEvalRuns`).
 *
 * An evaluation its server stopped is continued, not started again: when the release's latest
 * evaluation was cut short (given `resumes`), the next one scores only the cases its interrupted
 * runs had left, so no case is executed, or charged, twice.
 */
export class ReleaseEvaluationRunner {
  constructor(
    private readonly store: ReleaseEvaluationStore,
    private readonly scorerFor: ReleaseScorerFor,
    private readonly executor: ReleaseManifestExecutor,
    private readonly background: BackgroundEvalRuns = new BackgroundEvalRuns(),
    private readonly resumes?: ReleaseEvaluationResumeStore,
    /** Runs the preconditions of the release's capability before any case executes; without it none are checked. */
    private readonly preconditions?: PreconditionCheck,
    /** Records a suite's dataset runs; without it {@link startSuite} refuses. */
    private readonly suiteRuns?: SuiteEvaluationStore,
  ) {}

  /**
   * Evaluates the release and waits for every dataset's run; see {@link start}.
   *
   * @throws ReleaseEvaluationMisconfiguredError when the release, its manifest, its datasets or its
   *   scorer cannot be evaluated, or when a dataset could not be scored at all.
   */
  async run(releaseId: string, organizationId: string): Promise<ReleaseEvaluationOutcome> {
    const started = await this.start(releaseId, organizationId);
    return started.kind === 'started' ? started.done : started;
  }

  /**
   * Checks the release can be evaluated and starts evaluating it, for
   * `startedBy` (absent for the platform's own evaluations). A missing
   * release, an unknown scorer, or a capability with no dataset or an empty
   * one throws {@link ReleaseEvaluationMisconfiguredError} before anything
   * runs; otherwise a run is recorded per dataset, the cases run in the
   * background and `done` settles when every dataset's run has ended. When
   * the release's latest evaluation was interrupted and can be continued
   * (see {@link continuation}), its interrupted runs are continued instead:
   * a run is recorded for each, and only their cases left run. When another
   * server continued that evaluation first, it answers with what the
   * evaluation is now (see {@link afterRefusedContinuation}). `done`
   * rejects with {@link ReleaseEvaluationMisconfiguredError} when a dataset
   * could not be scored at all.
   *
   * The capability's preconditions are checked once the setup is known to be
   * sound and before any run is recorded.
   *
   * @throws PreconditionFailedError when a precondition of the release's capability did not pass; nothing was recorded.
   * @throws EvalRunCapacityError or EvalRunsStoppingError when the server cannot take the run now.
   */
  async start(releaseId: string, organizationId: string, startedBy?: string): Promise<ReleaseEvaluationStart> {
    const release = this.store.findReleaseInOrg(releaseId, organizationId);
    if (!release) throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} no longer exists`);
    const manifest = parseManifest(release);
    const scorer = releaseScorerOf(manifest);
    // One total per evaluation: its executions add to it as they finish, its judges as each call is booked.
    const spend = { usd: 0 };
    const onSpent = (costUsd: number): void => { spend.usd += costUsd; };
    if (!this.scorerFor(organizationId, onSpent).listEvaluators().includes(scorer)) {
      throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} names unknown evaluation scorer '${scorer}'`);
    }
    const plan = this.planDatasets(release, organizationId);
    await this.preconditions?.assertSatisfied({
      organizationId,
      actorId: startedBy ?? null,
      ...(release.capabilityVersionId ? { capabilityVersionId: release.capabilityVersionId } : { capabilityId: release.capabilityId }),
    });

    const key = releaseEvaluationKey(releaseId);
    const staleBefore = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();
    let continuation = this.continuation(releaseId, organizationId, plan, scorer);
    let runs: EvalRun[] | null = null;
    for (let claims = 1; ; claims++) {
      const next = continuation;
      try {
        runs = this.background.claim(key, organizationId, () => this.record(releaseId, organizationId, plan, scorer, next, startedBy ?? null, staleBefore));
      } catch (error) {
        if (error instanceof EvalRunAlreadyActiveError) return { kind: 'already_running' };
        throw error;
      }
      if (runs) break;
      // A fresh start is refused only while a live server evaluates the release.
      if (next.kind !== 'continue' || claims >= MAX_CLAIMS) return { kind: 'already_running' };
      const reread = this.afterRefusedContinuation(releaseId, organizationId, plan, scorer);
      if (reread.kind !== 'claim') return reread.answer;
      continuation = reread.continuation;
    }
    const continued = continuation.kind === 'continue' ? continuation.datasets : null;
    const claimed = runs;
    const steps = continued
      ? continued.map(({ dataset, remainder }, index): DatasetStep => ({ dataset, cases: remainder.cases, prior: remainder, run: claimed[index]! }))
      : plan.map((step, index): DatasetStep => ({ ...step, run: claimed[index]! }));
    const ids = claimed.map((run) => run.id);
    const done = this.background.launch({
      key,
      organizationId,
      heartbeat: () => this.store.heartbeatRuns(ids),
      ...(this.store.anyRunRunning ? { running: () => this.store.anyRunRunning?.(ids) ?? true } : {}),
      // Its judges stop with the evaluation: a cancel aborts a judge call in flight rather than waiting for it.
      work: (signal) => this.evaluate(release, organizationId, manifest, this.scorerFor(organizationId, onSpent, signal), steps, spend, signal),
    });
    return { kind: 'started', runs: claimed, done, ...(continuation.kind === 'fresh' && continuation.reason ? { freshStartReason: continuation.reason } : {}) };
  }

  /**
   * Starts a suite's dataset run: executes the release's own manifest on
   * every case of the given datasets of its capability, exactly as a release
   * evaluation does (in-process, under the organization's cost caps, after
   * the capability's preconditions, in the background, cancellable), and
   * grades each answer with the suite's graders. A run is recorded per
   * dataset with source `suite`, so it shows in the eval lists but never
   * promotes or keeps the release. At most one dataset run per suite works at
   * a time, across every server.
   *
   * An interrupted dataset run is not continued: running the suite again
   * starts afresh.
   *
   * @throws ReleaseEvaluationMisconfiguredError when suite runs are not
   *   configured, or the release, its manifest or a dataset (missing, not of
   *   the release's capability, or empty) cannot be run.
   * @throws PreconditionFailedError when a precondition of the release's capability did not pass; nothing was recorded.
   * @throws EvalRunCapacityError or EvalRunsStoppingError when the server cannot take the run now.
   */
  async startSuite(request: SuiteEvaluationRequest, organizationId: string): Promise<SuiteEvaluationStart> {
    const suiteRuns = this.suiteRuns;
    if (!suiteRuns) throw new ReleaseEvaluationMisconfiguredError('suite dataset runs are not configured');
    const release = this.store.findReleaseInOrg(request.releaseId, organizationId);
    if (!release) throw new ReleaseEvaluationMisconfiguredError(`release ${request.releaseId} no longer exists`);
    const manifest = parseManifest(release);
    const ofCapability = new Map(this.store.findDatasetsForCapabilityInOrg(release.capabilityId, organizationId).map((dataset) => [dataset.id, dataset]));
    const plan = request.datasetIds.map((datasetId): PlannedDataset => {
      const dataset = ofCapability.get(datasetId);
      if (!dataset) throw new ReleaseEvaluationMisconfiguredError(`dataset ${datasetId} is not a dataset of release ${release.id}'s capability`);
      return { dataset, cases: this.casesOf(dataset) };
    });
    if (plan.length === 0) throw new ReleaseEvaluationMisconfiguredError('the suite runs no datasets');
    await this.preconditions?.assertSatisfied({
      organizationId,
      actorId: request.startedBy ?? null,
      ...(release.capabilityVersionId ? { capabilityVersionId: release.capabilityVersionId } : { capabilityId: release.capabilityId }),
    });

    const key = suiteEvaluationKey(request.suiteId);
    const staleBefore = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();
    let runs: EvalRun[] | null;
    try {
      runs = this.background.claim(key, organizationId, () => suiteRuns.startSuiteRuns({
        releaseId: release.id,
        suiteId: request.suiteId,
        suiteVersionId: request.suiteVersionId,
        datasetIds: plan.map(({ dataset }) => dataset.id),
        scorer: request.scorer,
        startedBy: request.startedBy ?? null,
        staleBefore,
        plannedCaseIds: Object.fromEntries(plan.map(({ dataset, cases }) => [dataset.id, cases.map((testCase) => testCase.id)])),
      }, organizationId));
    } catch (error) {
      if (error instanceof EvalRunAlreadyActiveError) return { kind: 'already_running' };
      throw error;
    }
    if (!runs) return { kind: 'already_running' };
    const claimed = runs;
    const steps = plan.map((step, index): DatasetStep => ({ ...step, run: claimed[index]! }));
    const ids = claimed.map((run) => run.id);
    // Its executions add to it as they finish; the suite's judges are billed through their own gate.
    const spend = { usd: 0 };
    const done = this.background.launch({
      key,
      organizationId,
      heartbeat: () => this.store.heartbeatRuns(ids),
      ...(this.store.anyRunRunning ? { running: () => this.store.anyRunRunning?.(ids) ?? true } : {}),
      work: (signal) => this.evaluate(release, organizationId, manifest, request.gradersFor(signal), steps, spend, signal),
    });
    return { kind: 'started', runs: claimed, done };
  }

  /**
   * Records the evaluation's runs as `continuation` decides: the interrupted
   * runs continued, or a run per dataset of `plan`. Null when refused (see
   * {@link ReleaseEvaluationResumeStore.resumeReleaseRuns} and
   * {@link ReleaseEvaluationStore.startReleaseRuns}).
   */
  private record(
    releaseId: string,
    organizationId: string,
    plan: readonly PlannedDataset[],
    scorer: string,
    continuation: Continuation,
    startedBy: string | null,
    staleBefore: string,
  ): EvalRun[] | null {
    if (continuation.kind === 'continue' && this.resumes) {
      return this.resumes.resumeReleaseRuns({
        releaseId,
        runIds: continuation.datasets.map(({ run }) => run.id),
        startedBy,
        staleBefore,
        plannedCaseIds: Object.fromEntries(continuation.datasets.map(({ run, remainder }) => [run.id, remainder.plannedCaseIds])),
      }, organizationId);
    }
    return this.store.startReleaseRuns({
      releaseId,
      datasetIds: plan.map(({ dataset }) => dataset.id),
      scorer,
      startedBy,
      staleBefore,
      plannedCaseIds: Object.fromEntries(plan.map(({ dataset, cases }) => [dataset.id, cases.map((testCase) => testCase.id)])),
      ...(continuation.kind === 'fresh' && continuation.reason !== undefined ? { freshStartReason: continuation.reason } : {}),
    }, organizationId);
  }

  /**
   * What a request does once its claim to continue the release's latest
   * evaluation was refused, the evaluation having changed since it was read:
   * reads it again and answers with its actual state. Still running (another
   * server continued it): `already_running`. Ended with nothing left
   * interrupted (another server continued it to its end): `already_ended`,
   * with its runs. Otherwise the request claims again over what it read: the
   * evaluation's new remainder when it was cut short again, or a fresh start,
   * with its reason, when it can no longer be continued (say, the retention
   * sweep purged what it scored).
   */
  private afterRefusedContinuation(
    releaseId: string,
    organizationId: string,
    plan: readonly PlannedDataset[],
    scorer: string,
  ): { kind: 'claim'; continuation: Continuation } | { kind: 'answer'; answer: ReleaseEvaluationStart } {
    const runs = this.resumes?.latestReleaseEvaluationInOrg(releaseId, organizationId) ?? [];
    if (runs.some((run) => run.status === 'running')) return { kind: 'answer', answer: { kind: 'already_running' } };
    const continuation = this.continuation(releaseId, organizationId, plan, scorer, runs);
    if (continuation.kind === 'fresh' && continuation.reason === undefined && runs.length > 0) {
      return { kind: 'answer', answer: { kind: 'already_ended', runs } };
    }
    return { kind: 'claim', continuation };
  }

  /**
   * The interrupted runs of the release's latest evaluation to continue, or
   * why a new evaluation starts instead. It is continued only when it was cut
   * short (a run is interrupted) and nothing else went wrong (every other run
   * scored its dataset), it covers exactly the datasets `plan` evaluates now,
   * with the same scorer, and each interrupted run recorded its cases and
   * still has the results it scored. Each continuation covers its dataset as
   * it is now: every case its interrupted run had not scored, cases added
   * since included. A run that finished is not scored again, so the
   * evaluation starts afresh when its dataset gained a case it did not score.
   */
  private continuation(
    releaseId: string,
    organizationId: string,
    plan: readonly PlannedDataset[],
    scorer: string,
    latest?: readonly EvalRun[],
  ): Continuation {
    const resumes = this.resumes;
    if (!resumes) return { kind: 'fresh' };
    const runs = latest ?? resumes.latestReleaseEvaluationInOrg(releaseId, organizationId);
    if (!runs.some((run) => run.status === 'interrupted')) return { kind: 'fresh' };
    const ended = runs.find((run) => !CONTINUABLE_STATUSES.has(run.status));
    if (ended) return { kind: 'fresh', reason: `its run ${ended.id} on dataset ${ended.datasetId} ended ${ended.status}` };
    const rescored = runs.find((run) => run.scorer !== scorer);
    if (rescored) return { kind: 'fresh', reason: `the release is now scored by '${scorer}', not '${rescored.scorer}'` };
    const planned = new Map(plan.map((step) => [step.dataset.id, step]));
    if (runs.length !== planned.size || new Set(runs.map((run) => run.datasetId)).size !== runs.length || runs.some((run) => !planned.has(run.datasetId))) {
      return { kind: 'fresh', reason: 'the capability\'s datasets changed since it started' };
    }
    const continued: ContinuedDataset[] = [];
    for (const run of runs) {
      const step = planned.get(run.datasetId);
      if (!step) continue;
      if (run.status !== 'interrupted') {
        // A finished run is not scored again, so a case added to its dataset since would never be scored.
        const planned = resumes.plannedCaseIds(run.id);
        // With no plan its results say what it scored; once retention deleted them, nothing does.
        if (planned === null && run.resultsPurgedAt !== undefined) {
          return { kind: 'fresh', reason: `its finished run ${run.id} on dataset ${run.datasetId} recorded no plan and ${FINISHED_RESULTS_PURGED_REASON}` };
        }
        const covered = new Set(planned ?? resumes.findResultsByRunId(run.id).flatMap((result) => (result.caseId === null ? [] : [result.caseId])));
        const unscored = step.cases.find((testCase) => !covered.has(testCase.id));
        if (unscored) return { kind: 'fresh', reason: `dataset ${run.datasetId} has cases its finished run ${run.id} did not score, such as case ${unscored.id}` };
        continue;
      }
      if (run.resultsPurgedAt !== undefined) return { kind: 'fresh', reason: `run ${run.id}: ${RESULTS_PURGED_REASON}` };
      const next = currentRemainderOf(resumes.plannedCaseIds(run.id), resumes.findResultsByRunId(run.id), step.cases);
      if (next.kind === 'unavailable') return { kind: 'fresh', reason: `run ${run.id}: ${next.reason}` };
      continued.push({ dataset: step.dataset, run, remainder: next.remainder });
    }
    return { kind: 'continue', datasets: continued };
  }

  private async evaluate(
    release: Release,
    organizationId: string,
    manifest: Manifest,
    caseScorer: DatasetCaseScorer,
    plan: readonly DatasetStep[],
    spend: { usd: number },
    signal: AbortSignal,
  ): Promise<ReleaseEvaluationOutcome> {
    const releaseId = release.id;
    const hash = computeManifestHashFromJson(release.manifest);
    const runs: EvalRun[] = [];
    const failures: string[] = [];
    for (const step of plan) {
      if (signal.aborted) break;
      try {
        const ended = await this.evaluateDataset(release, organizationId, manifest, hash, caseScorer, step, spend, signal);
        if (ended) runs.push(ended);
      } catch (error) {
        if (signal.aborted) break;
        failures.push(`dataset ${step.dataset.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (signal.aborted) {
      // A cancel already ended the runs; a shutdown ends those it cut short here.
      if (stoppedByShutdown(signal)) this.store.endRuns(plan.map(({ run }) => run.id), 'interrupted', EVAL_RUN_STOPPED_ERROR);
      return { kind: 'stopped', runs, costUsd: spend.usd };
    }
    if (failures.length > 0) {
      throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} evaluation failed for ${failures.join('; ')}`, spend.usd);
    }
    return { kind: 'completed', runs, costUsd: spend.usd };
  }

  private planDatasets(release: Release, organizationId: string): PlannedDataset[] {
    const datasets = this.store.findDatasetsForCapabilityInOrg(release.capabilityId, organizationId);
    if (datasets.length === 0) {
      throw new ReleaseEvaluationMisconfiguredError(`release ${release.id} has no evaluation datasets for its capability`);
    }
    return datasets.map((dataset) => ({ dataset, cases: this.casesOf(dataset) }));
  }

  /** The dataset's cases. @throws ReleaseEvaluationMisconfiguredError when it has none. */
  private casesOf(dataset: Dataset): DatasetCase[] {
    const cases = this.store.findCases(dataset.id);
    if (cases.length === 0) throw new ReleaseEvaluationMisconfiguredError(`evaluation dataset ${dataset.id} has no cases`);
    return cases;
  }

  private async evaluateDataset(
    release: Release,
    organizationId: string,
    manifest: Manifest,
    hash: string,
    caseScorer: DatasetCaseScorer,
    step: DatasetStep,
    spend: { usd: number },
    signal: AbortSignal,
  ): Promise<EvalRun | null> {
    const { run: evalRun, cases, prior } = step;
    const getActual = async (inputs: Record<string, unknown>): Promise<ActualOutput> => {
      const trace = await this.executor.execute(hash, manifest, {
        executionId: randomUUID(),
        inputs,
        environment: release.environment,
        organizationId,
        signal,
      });
      // Each case runs under a new execution id, so its trace's cumulative cost is its own.
      spend.usd += trace.totalCost;
      if (trace.status !== 'completed') throw new Error(trace.error ?? `execution ${trace.status}`);
      return actualFromTrace(trace);
    };
    try {
      const result = await caseScorer.runEval(evalRun, cases, getActual, undefined, manifest, (caseResult) => {
        this.store.addResult({
          runId: evalRun.id,
          caseId: caseResult.caseId,
          seq: caseResult.seq,
          passed: caseResult.passed,
          actual: caseResult.actual,
          error: caseResult.error,
          latencyMs: caseResult.latencyMs,
        });
      }, signal);
      // A continued run is scored over every case it plans, the ones its interrupted run scored included.
      // Null when the run was cancelled after its last case: the cancel stands.
      return this.store.updateRun(evalRun.id, prior ? continuedTally(prior, result) : result);
    } catch (error) {
      if (!signal.aborted) this.store.updateRun(evalRun.id, { score: 0, passed: 0, failed: 0, total: 0, status: 'error' });
      throw error;
    }
  }
}

function parseManifest(release: Release): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(release.manifest);
  } catch {
    throw new ReleaseEvaluationMisconfiguredError(`release ${release.id} has a manifest that is not valid JSON`);
  }
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ReleaseEvaluationMisconfiguredError(
      `release ${release.id} has an invalid manifest: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}
