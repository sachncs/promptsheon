import { randomUUID } from 'node:crypto';
import { ManifestSchema, type DatasetCase, type Dataset, type EvalRun, type EvalRunSource, type Manifest, type Release } from '@promptsheon/shared';
import { actualFromTrace, type ActualOutput, type CaseResult } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';
import { computeManifestHashFromJson } from '../repos/manifest.js';

/** Scorer used when the manifest declares none; needs no judge model. */
const DEFAULT_SCORER = 'deterministic';

/** Raised when a release cannot be evaluated until an operator fixes its setup. */
export class ReleaseEvaluationMisconfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseEvaluationMisconfiguredError';
  }
}

/** Reads and writes the release and dataset rows an evaluation needs, scoped to an organization. */
export interface ReleaseEvaluationStore {
  findReleaseInOrg(releaseId: string, organizationId: string): Release | null;
  findDatasetsForCapabilityInOrg(capabilityId: string, organizationId: string): Dataset[];
  findCases(datasetId: string): DatasetCase[];
  createRun(data: { releaseId: string; datasetId: string; scorer: string; source: EvalRunSource }, organizationId: string): EvalRun | null;
  updateRun(id: string, data: Pick<EvalRun, 'score' | 'passed' | 'failed' | 'total' | 'status'>): EvalRun | null;
  addResult(data: { runId: string; caseId: string | null; seq: number; passed: boolean; actual: string; error: string; latencyMs: number }): unknown;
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
  ): Promise<EvalRun>;
}

/**
 * The scorer for one organization's release evaluations, whose judge model
 * calls are billed to that organization (`EvaluationAgent.billedTo`).
 */
export type ReleaseScorerFor = (organizationId: string) => ReleaseCaseScorer;

/** Runs a manifest in-process; satisfied by `ManifestGraphExecutor`. */
export interface ReleaseManifestExecutor {
  execute(manifestHash: string, manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace>;
}

/** Outcome of one evaluation request: the runs it recorded, or why it did not start. */
export type ReleaseEvaluationOutcome =
  | { kind: 'completed'; runs: EvalRun[] }
  | { kind: 'already_running' };

/** A started evaluation, whose cases run in the background, or why it did not start. */
export type ReleaseEvaluationStart =
  | { kind: 'started'; done: Promise<ReleaseEvaluationOutcome> }
  | { kind: 'already_running' };

/**
 * Evaluates a release by executing its own manifest once per dataset case and scoring the outputs.
 *
 * Executions run in-process with the release's organization so cost caps and the ledger apply.
 * One `EvalRun` is recorded per dataset of the release's capability, exactly as the eval route
 * records an externally produced run, so the release gate and the canary monitor see it. At most
 * one evaluation per release runs at a time.
 */
export class ReleaseEvaluationRunner {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly store: ReleaseEvaluationStore,
    private readonly scorerFor: ReleaseScorerFor,
    private readonly executor: ReleaseManifestExecutor,
  ) {}

  /**
   * Evaluate `releaseId` over every dataset of its capability.
   *
   * @throws ReleaseEvaluationMisconfiguredError when the release, its manifest, its datasets or its
   *   scorer cannot be evaluated, or when a dataset could not be scored at all.
   */
  /** Evaluates the release and waits for every dataset's run. */
  async run(releaseId: string, organizationId: string): Promise<ReleaseEvaluationOutcome> {
    const started = this.start(releaseId, organizationId);
    return started.kind === 'started' ? started.done : started;
  }

  /**
   * Checks the release can be evaluated and starts evaluating it. A missing
   * release, an unknown scorer, or a capability with no dataset or an empty
   * one throws {@link ReleaseEvaluationMisconfiguredError} before anything
   * runs; otherwise the cases run in the background and `done` settles when
   * every dataset's run is recorded.
   */
  start(releaseId: string, organizationId: string): ReleaseEvaluationStart {
    const release = this.store.findReleaseInOrg(releaseId, organizationId);
    if (!release) throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} no longer exists`);
    const manifest = parseManifest(release);
    const scorer = manifest.evaluation.primaryScorer ?? manifest.evaluation.scorers[0] ?? DEFAULT_SCORER;
    const caseScorer = this.scorerFor(organizationId);
    if (!caseScorer.listEvaluators().includes(scorer)) {
      throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} names unknown evaluation scorer '${scorer}'`);
    }
    const plan = this.planDatasets(release, organizationId);

    if (this.inFlight.has(releaseId)) return { kind: 'already_running' };
    this.inFlight.add(releaseId);
    return { kind: 'started', done: this.evaluate(release, organizationId, manifest, caseScorer, scorer, plan) };
  }

  private async evaluate(
    release: Release,
    organizationId: string,
    manifest: Manifest,
    caseScorer: ReleaseCaseScorer,
    scorer: string,
    plan: Array<{ dataset: Dataset; cases: DatasetCase[] }>,
  ): Promise<ReleaseEvaluationOutcome> {
    const releaseId = release.id;
    try {
      const hash = computeManifestHashFromJson(release.manifest);
      const runs: EvalRun[] = [];
      const failures: string[] = [];
      for (const { dataset, cases } of plan) {
        try {
          runs.push(await this.evaluateDataset(release, organizationId, manifest, hash, caseScorer, scorer, dataset, cases));
        } catch (error) {
          failures.push(`dataset ${dataset.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failures.length > 0) {
        throw new ReleaseEvaluationMisconfiguredError(`release ${releaseId} evaluation failed for ${failures.join('; ')}`);
      }
      return { kind: 'completed', runs };
    } finally {
      this.inFlight.delete(releaseId);
    }
  }

  private planDatasets(release: Release, organizationId: string): Array<{ dataset: Dataset; cases: DatasetCase[] }> {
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
    scorer: string,
    dataset: Dataset,
    cases: DatasetCase[],
  ): Promise<EvalRun> {
    const evalRun = this.store.createRun({ releaseId: release.id, datasetId: dataset.id, scorer, source: 'release' }, organizationId);
    if (!evalRun) throw new Error('evaluation run could not be created');
    const getActual = async (inputs: Record<string, unknown>): Promise<ActualOutput> => {
      const trace = await this.executor.execute(hash, manifest, {
        executionId: randomUUID(),
        inputs,
        environment: release.environment,
        organizationId,
      });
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
      });
      this.store.updateRun(evalRun.id, result);
      return result;
    } catch (error) {
      this.store.updateRun(evalRun.id, { score: 0, passed: 0, failed: 0, total: 0, status: 'error' });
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
