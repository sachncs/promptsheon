import { randomUUID } from 'node:crypto';
import { assessJudgeCalibration, passAtK, passHatK, usesModelJudge, type CalibrationPair, type CalibrationStatus, type EvalSuite, type EvalSuiteVersion, type GraderSpec, type SuiteRunSubject } from '@promptsheon/shared';
import type { ToolCallRecord } from '../evaluation/evaluators.js';

/** A single externally supplied trial evaluated by a suite. */
export interface EvalTrial {
  caseId: string;
  output: string;
  transcript?: string;
  finalState?: Record<string, unknown>;
  toolCalls?: ToolCallRecord[];
  referenceTranscript?: string;
}

/** Input accepted by a suite run. */
export interface EvalSuiteRunInput {
  suiteVersionId?: string;
  /** Number of trials; when given it must equal the number supplied. */
  n?: number;
  /** Trials drawn per pass@k and pass^k estimate; at most the number of trials. */
  k?: number;
  /** The trials to grade; a run grades only what it is given. */
  trials: EvalTrial[];
  /**
   * The manifest the product executed to produce `trials`. Set only by the
   * product's own executor, never from a request, so a run with a subject is
   * evidence about that manifest.
   */
  subject?: SuiteRunSubject;
}


/** Minimal grader result required by the suite use cases. */
interface GraderResult {
  results: ReadonlyArray<{ evaluated?: boolean }>;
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
  create(specs: GraderSpec[], organizationId: string): { run(input: EvalTrial): Promise<GraderResult> };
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

/** Durable persistence port for suite runs and per-trial grader results. */
export interface EvalSuiteRunStore {
  createRun(input: { id: string; suiteId: string; suiteVersionId: string; n: number; k: number; startedAt: string; subject?: SuiteRunSubject }): void;
  addTrialResult(input: {
    runId: string;
    seq: number;
    caseId: string;
    passed: boolean;
    weightedScore: number;
    trial: Record<string, unknown>;
    graderResult: Record<string, unknown>;
  }): void;
  finishRun(input: { id: string; passAtK: number; passHatK: number; rawScore: number; passed: boolean; borderlineCount: number; finishedAt: string }): void;
  failRun(id: string, error: string, finishedAt?: string): void;
}

/**
 * Outcome of running a suite: `suite-not-found`, `version-not-found`, or `success` carrying the run
 * id and its results.
 */
export type EvalSuiteRunResult =
  | { kind: 'suite-not-found' }
  | { kind: 'version-not-found' }
  | {
      kind: 'success';
      value: {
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
      };
    };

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
  };
}

/** Coordinates suite version selection, grading, scoring, and review routing. */
export class EvalSuiteService {
  constructor(
    private readonly store: EvalSuiteStore,
    private readonly graders: GraderFactory,
    private readonly reviews: HumanReviewQueue,
    private readonly runStore?: EvalSuiteRunStore,
    private readonly calibration?: JudgeCalibrationSource,
  ) {}

  /**
   * How far the suite's model judge is trusted, or null when its graders
   * need no judge. With no labels to measure against it is `insufficient`.
   */
  judgeCalibrationOf(suiteId: string, graders: ReadonlyArray<{ kind: string }>, organizationId: string): CalibrationStatus | null {
    if (!usesModelJudge(graders)) return null;
    return assessJudgeCalibration(this.calibration?.labelledTrialsInOrg(suiteId, organizationId) ?? []).status;
  }

  async run(
    suiteId: string,
    organizationId: string,
    input: EvalSuiteRunInput,
  ): Promise<EvalSuiteRunResult> {
    const suite = this.store.findByIdInOrg(suiteId, organizationId);
    if (!suite) return { kind: 'suite-not-found' };

    const version = input.suiteVersionId
      ? this.store.findVersionByIdInOrg(input.suiteVersionId, organizationId)
      : this.store.findVersionInOrg(suiteId, suite.currentVersion, organizationId);
    if (!version) return { kind: 'version-not-found' };

    const trials = input.trials;
    // The estimates are over the trials actually graded, never a caller-claimed count.
    const n = trials.length;
    const k = input.k ?? 1;
    const runner = this.graders.create(version.graderConfig, organizationId);
    const runId = `run-${randomUUID()}`;
    this.runStore?.createRun({
      id: runId,
      suiteId: suite.id,
      suiteVersionId: version.id,
      n,
      k,
      startedAt: new Date().toISOString(),
      ...(input.subject ? { subject: input.subject } : {}),
    });
    let results: Array<{ trial: EvalTrial; result: GraderResult }>;
    try {
      // Trials are graded one at a time so a suite's judge calls do not burst the provider.
      results = [];
      for (const trial of trials) results.push({ trial, result: await runner.run(trial) });
    } catch (error) {
      this.runStore?.failRun(runId, error instanceof Error ? error.message : 'grader failed');
      throw error;
    }
    const successes = results.filter(({ result }) => result.passed).length;
    const rawScore = results.reduce((total, { result }) => total + result.weightedScore, 0) / Math.max(1, results.length);
    const borderline = results.filter(
      ({ result }) => Math.abs(result.weightedScore - version.passThreshold) <= version.borderlineBand && !result.passed,
    );
    results.forEach(({ trial, result }, seq) => {
      this.runStore?.addTrialResult({
        runId,
        seq,
        caseId: trial.caseId,
        passed: result.passed,
        weightedScore: result.weightedScore,
        trial: serializeTrial(trial),
        graderResult: serializeGraderResult(result),
      });
    });
    const passAtKValue = passAtK(n, k, successes);
    const passHatKValue = passHatK(n, k, successes);
    const passed = suitePasses(results.map(({ result }) => result), version.passThreshold);
    this.runStore?.finishRun({
      id: runId,
      passAtK: passAtKValue,
      passHatK: passHatKValue,
      rawScore,
      passed,
      borderlineCount: borderline.length,
      finishedAt: new Date().toISOString(),
    });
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
