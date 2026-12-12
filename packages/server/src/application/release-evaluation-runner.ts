import { randomUUID } from 'node:crypto';
import { ManifestSchema, type DatasetCase, type Dataset, type EvalRun, type Manifest, type Release } from '@promptsheon/shared';
import { actualFromTrace, type ActualOutput, type CaseResult } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';
import { computeManifestHashFromJson } from '../repos/manifest.js';
import {
  BackgroundEvalRuns,
  EVAL_RUN_STALE_AFTER_MS,
  EVAL_RUN_STOPPED_ERROR,
  EvalRunAlreadyActiveError,
  stoppedByShutdown,
} from './background-eval-runs.js';

/** Scorer used when the manifest declares none; needs no judge model. */
const DEFAULT_SCORER = 'deterministic';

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
    data: { releaseId: string; datasetIds: readonly string[]; scorer: string; startedBy: string | null; staleBefore: string },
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

/** Scores dataset cases; satisfied by `EvaluationAgent`. */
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
 * `interrupted`.
 */
export type ReleaseEvaluationOutcome =
  | { kind: 'completed'; runs: EvalRun[]; costUsd: number }
  | { kind: 'stopped'; runs: EvalRun[]; costUsd: number }
  | { kind: 'already_running' };

/**
 * A started evaluation, with the run it recorded for each dataset, whose
 * cases run in the background; or why it did not start.
 */
export type ReleaseEvaluationStart =
  | { kind: 'started'; runs: EvalRun[]; done: Promise<ReleaseEvaluationOutcome> }
  | { kind: 'already_running' };

/** The key a release's evaluation works under in {@link BackgroundEvalRuns}. */
export function releaseEvaluationKey(releaseId: string): string {
  return `release-evaluation:${releaseId}`;
}

/** A dataset of the release's capability to evaluate, with its cases. */
interface PlannedDataset {
  dataset: Dataset;
  cases: DatasetCase[];
}

/**
 * Evaluates a release by executing its own manifest once per dataset case and scoring the outputs.
 *
 * Executions run in-process with the release's organization so cost caps and the ledger apply.
 * One `EvalRun` is recorded per dataset of the release's capability, exactly as the eval route
 * records an externally produced run, so the release gate and the canary monitor see it. At most
 * one evaluation per release runs at a time, across every server: its runs are recorded, all
 * running, before any case runs, and keep a heartbeat while it works (see `BackgroundEvalRuns`).
 */
export class ReleaseEvaluationRunner {
  constructor(
    private readonly store: ReleaseEvaluationStore,
    private readonly scorerFor: ReleaseScorerFor,
    private readonly executor: ReleaseManifestExecutor,
    private readonly background: BackgroundEvalRuns = new BackgroundEvalRuns(),
  ) {}

  /**
   * Evaluates the release and waits for every dataset's run; see {@link start}.
   *
   * @throws ReleaseEvaluationMisconfiguredError when the release, its manifest, its datasets or its
   *   scorer cannot be evaluated, or when a dataset could not be scored at all.
   */
  async run(releaseId: string, organizationId: string): Promise<ReleaseEvaluationOutcome> {
    const started = this.start(releaseId, organizationId);
    return started.kind === 'started' ? started.done : started;
  }

  /**
   * Checks the release can be evaluated and starts evaluating it, for
   * `startedBy` (absent for the platform's own evaluations). A missing
   * release, an unknown scorer, or a capability with no dataset or an empty
   * one throws {@link ReleaseEvaluationMisconfiguredError} before anything
   * runs; otherwise a run is recorded per dataset, the cases run in the
   * background and `done` settles when every dataset's run has ended. It
   * rejects with {@link ReleaseEvaluationMisconfiguredError} when a dataset
   * could not be scored at all.
   *
   * @throws EvalRunCapacityError or EvalRunsStoppingError when the server cannot take the run now.
   */
  start(releaseId: string, organizationId: string, startedBy?: string): ReleaseEvaluationStart {
    const release = this.store.findReleaseInOrg(releaseId, organizationId);
    if (!release) throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} no longer exists`);
    const manifest = parseManifest(release);
    const scorer = manifest.evaluation.primaryScorer ?? manifest.evaluation.scorers[0] ?? DEFAULT_SCORER;
    // One total per evaluation: its executions add to it as they finish, its judges as each call is booked.
    const spend = { usd: 0 };
    const onSpent = (costUsd: number): void => { spend.usd += costUsd; };
    if (!this.scorerFor(organizationId, onSpent).listEvaluators().includes(scorer)) {
      throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} names unknown evaluation scorer '${scorer}'`);
    }
    const plan = this.planDatasets(release, organizationId);

    const key = releaseEvaluationKey(releaseId);
    let runs: EvalRun[] | null;
    try {
      runs = this.background.claim(key, organizationId, () => this.store.startReleaseRuns({
        releaseId,
        datasetIds: plan.map(({ dataset }) => dataset.id),
        scorer,
        startedBy: startedBy ?? null,
        staleBefore: new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString(),
      }, organizationId));
    } catch (error) {
      if (error instanceof EvalRunAlreadyActiveError) return { kind: 'already_running' };
      throw error;
    }
    if (!runs) return { kind: 'already_running' };
    const claimed = runs;
    const ids = claimed.map((run) => run.id);
    const done = this.background.launch({
      key,
      organizationId,
      heartbeat: () => this.store.heartbeatRuns(ids),
      ...(this.store.anyRunRunning ? { running: () => this.store.anyRunRunning?.(ids) ?? true } : {}),
      // Its judges stop with the evaluation: a cancel aborts a judge call in flight rather than waiting for it.
      work: (signal) => this.evaluate(release, organizationId, manifest, this.scorerFor(organizationId, onSpent, signal), plan.map((step, index) => ({ ...step, run: claimed[index]! })), spend, signal),
    });
    return { kind: 'started', runs: claimed, done };
  }

  private async evaluate(
    release: Release,
    organizationId: string,
    manifest: Manifest,
    caseScorer: ReleaseCaseScorer,
    plan: Array<PlannedDataset & { run: EvalRun }>,
    spend: { usd: number },
    signal: AbortSignal,
  ): Promise<ReleaseEvaluationOutcome> {
    const releaseId = release.id;
    const hash = computeManifestHashFromJson(release.manifest);
    const runs: EvalRun[] = [];
    const failures: string[] = [];
    for (const { dataset, cases, run } of plan) {
      if (signal.aborted) break;
      try {
        const ended = await this.evaluateDataset(release, organizationId, manifest, hash, caseScorer, run, cases, spend, signal);
        if (ended) runs.push(ended);
      } catch (error) {
        if (signal.aborted) break;
        failures.push(`dataset ${dataset.id}: ${error instanceof Error ? error.message : String(error)}`);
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
    return datasets.map((dataset) => {
      const cases = this.store.findCases(dataset.id);
      if (cases.length === 0) throw new ReleaseEvaluationMisconfiguredError(`evaluation dataset ${dataset.id} has no cases`);
      return { dataset, cases };
    });
  }

  private async evaluateDataset(
    release: Release,
    organizationId: string,
    manifest: Manifest,
    hash: string,
    caseScorer: ReleaseCaseScorer,
    evalRun: EvalRun,
    cases: DatasetCase[],
    spend: { usd: number },
    signal: AbortSignal,
  ): Promise<EvalRun | null> {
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
      // Null when the run was cancelled after its last case: the cancel stands.
      return this.store.updateRun(evalRun.id, result);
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
