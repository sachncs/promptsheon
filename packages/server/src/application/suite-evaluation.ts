import type {
  DatasetCase,
  EvalRun,
  EvalSuite,
  EvalSuiteVersion,
  GraderSpec,
  Release,
  SuiteDataset,
  SuiteRunRelease,
} from '@promptsheon/shared';
import { parseEvaluationInputs, type ActualOutput, type CaseResult } from '../agents/evaluation/evaluation.js';
import { GraderRunner } from '../agents/evaluation/grader-runner.js';
import type { RubricGrader } from '../evaluation/rubric-judge.js';
import { suitePasses, type EvalTrial, type GraderFactory, type GraderResult } from './eval-suite-service.js';
import type {
  DatasetCaseScorer,
  ReleaseEvaluationOutcome,
  SuiteEvaluationRequest,
  SuiteEvaluationStart,
} from './release-evaluation-runner.js';
import { referenceOf } from './suite-subject-runner.js';

/**
 * Release statuses that no longer stand for the capability: withdrawn,
 * refused, or replaced. A suite never runs one unless named.
 */
const RETIRED_RELEASE_STATUSES: ReadonlySet<string> = new Set(['rolled_back', 'rejected', 'superseded']);

/**
 * The capability's current version among its releases: the newest release
 * (highest capability version, then newest) that was not rolled back,
 * rejected or superseded; null when it has none.
 */
export function currentReleaseOf(releases: readonly Release[]): Release | null {
  const standing = releases.filter((release) => !RETIRED_RELEASE_STATUSES.has(release.status));
  standing.sort((a, b) => b.capabilityVersion - a.capabilityVersion || b.createdAt.localeCompare(a.createdAt));
  return standing[0] ?? null;
}

/** A release as a suite page names it. */
function runReleaseOf(release: Release): SuiteRunRelease {
  return { id: release.id, capabilityVersion: release.capabilityVersion, environment: release.environment, status: release.status };
}

/**
 * The grader factory suites grade with: every grader but `llm_rubric` is
 * decided without a model; rubrics go to `rubricGraderFor`'s grader, billed
 * to the organization, or are reported not evaluated without one.
 */
export function suiteGraderFactory(rubricGraderFor?: (organizationId: string, signal?: AbortSignal) => RubricGrader): GraderFactory {
  return {
    create: (specs: GraderSpec[], organizationId: string, signal?: AbortSignal) => {
      const runner = new GraderRunner(specs, rubricGraderFor?.(organizationId, signal));
      return { run: (input: EvalTrial) => runner.run(input) };
    },
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a case's graders said, for its result: each grader's reason, or the trial's score when none gave one. */
function reasoningOf(grade: GraderResult): string {
  const reasons = grade.results.flatMap((result) => (result.reason ? [result.reason] : []));
  return reasons.length > 0 ? reasons.join('; ') : `weighted score ${grade.weightedScore.toFixed(2)}`;
}

/**
 * Grades a dataset's cases with an eval suite's graders as a release
 * evaluation executes them, in place of the release's own scorer. Each case
 * is executed, its answer and tool calls graded as a trial (the case's
 * plain-text expected answer as the reference transcript), and its result
 * recorded; a case that could not be executed or graded is an `error`
 * result, counted as failed, and the run goes on. The run's score is the
 * mean weighted score of its cases (0 for an errored one), and it passes
 * only when the suite would pass those trials at its threshold and no case
 * errored.
 */
export class SuiteCaseGrader implements DatasetCaseScorer {
  constructor(
    private readonly graders: { run(input: EvalTrial): Promise<GraderResult> },
    private readonly passThreshold: number,
  ) {}

  /** Executes and grades `cases` in order; stops between cases, rejecting with its reason, when `signal` aborts. */
  async runEval(
    evalRun: EvalRun,
    cases: DatasetCase[],
    getActual: (inputs: Record<string, unknown>) => Promise<ActualOutput>,
    onProgress?: (completed: number, total: number) => void,
    _manifest?: unknown,
    onCaseResult?: (result: CaseResult) => void,
    signal?: AbortSignal,
  ): Promise<EvalRun> {
    const graded: GraderResult[] = [];
    let passed = 0;
    let errored = 0;
    for (const [index, testCase] of cases.entries()) {
      signal?.throwIfAborted();
      const result = await this.gradeCase(testCase, getActual, graded);
      signal?.throwIfAborted();
      if (result.outcome === 'error') errored++;
      if (result.passed) passed++;
      onCaseResult?.(result);
      onProgress?.(index + 1, cases.length);
    }
    const total = cases.length;
    const score = total === 0 ? 0 : graded.reduce((sum, grade) => sum + grade.weightedScore, 0) / total;
    const runPassed = errored === 0 && suitePasses(graded, this.passThreshold);
    return {
      ...evalRun,
      score,
      passed,
      failed: total - passed,
      total,
      status: runPassed ? 'passed' : 'failed',
      finishedAt: new Date().toISOString(),
    };
  }

  /** Executes and grades one case, adding its grade to `graded` when it was graded. */
  private async gradeCase(
    testCase: DatasetCase,
    getActual: (inputs: Record<string, unknown>) => Promise<ActualOutput>,
    graded: GraderResult[],
  ): Promise<CaseResult> {
    const startedAt = Date.now();
    let actual = '';
    try {
      const produced = await getActual(parseEvaluationInputs(testCase.inputs));
      const answer = typeof produced === 'string' ? { output: produced } : produced;
      actual = answer.output;
      const reference = referenceOf(testCase.expected);
      const grade = await this.graders.run({
        caseId: testCase.id,
        output: answer.output,
        transcript: answer.transcript ?? answer.output,
        ...(answer.toolCalls ? { toolCalls: answer.toolCalls } : {}),
        ...(reference !== undefined ? { referenceTranscript: reference } : {}),
      });
      graded.push(grade);
      return {
        caseId: testCase.id,
        seq: testCase.seq,
        passed: grade.passed,
        outcome: grade.passed ? 'pass' : 'fail',
        actual,
        error: reasoningOf(grade),
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        caseId: testCase.id,
        seq: testCase.seq,
        passed: false,
        outcome: 'error',
        actual,
        error: `evaluation error: ${describeError(error)}`,
        latencyMs: Date.now() - startedAt,
      };
    }
  }
}

/** The suite reads a dataset run needs, each scoped to an organization; satisfied by `EvalSuiteRepo`. */
export interface SuiteEvaluationSuites {
  findByIdInOrg(id: string, organizationId: string): EvalSuite | null;
  findVersionInOrg(suiteId: string, version: number, organizationId: string): EvalSuiteVersion | null;
  /** The datasets the suite runs, in order, each with its case count. */
  listDatasetsInOrg(suiteId: string, organizationId: string): Array<{ id: string; name: string; sealed: boolean; caseCount: number }>;
}

/** The release reads a dataset run needs; satisfied by `ReleaseRepo`. */
export interface SuiteEvaluationReleases {
  findByIdInOrg(id: string, organizationId: string): Release | null;
  findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Release[];
}

/** Starts a suite's dataset run; satisfied by `ReleaseEvaluationRunner`. */
export interface SuiteEvaluationRunner {
  startSuite(request: SuiteEvaluationRequest, organizationId: string): Promise<SuiteEvaluationStart>;
}

/** Collaborators of {@link SuiteEvaluationService}. */
export interface SuiteEvaluationDeps {
  suites: SuiteEvaluationSuites;
  releases: SuiteEvaluationReleases;
  runner: SuiteEvaluationRunner;
  graders: GraderFactory;
}

/** Who asks for a suite's datasets or starts its run: the member, and whether they are an admin. */
export interface SuiteEvaluationCaller {
  userId: string;
  admin: boolean;
}

/** A suite's datasets as its reader may see them, and the release running the suite would execute. */
export interface SuiteEvaluationTarget {
  datasets: SuiteDataset[];
  release: SuiteRunRelease | null;
}

/** Why a suite's dataset run did not start, found before anything ran. */
export type SuiteEvaluationRefusal =
  | { kind: 'suite-not-found' }
  | { kind: 'version-not-found' }
  | { kind: 'no-datasets' }
  | { kind: 'no-release' }
  | { kind: 'release-not-found' }
  | { kind: 'release-mismatch' }
  | { kind: 'sealed'; datasetName: string }
  | { kind: 'already-running' };

/** A started dataset run: the release it executes and the run recorded per dataset; `done` settles as they end. */
export interface SuiteEvaluationStarted {
  kind: 'started';
  release: SuiteRunRelease;
  runs: EvalRun[];
  done: Promise<ReleaseEvaluationOutcome>;
}

/**
 * Runs an eval suite's datasets through the agent: the capability's current
 * release (or a named release of it) executes every case of the datasets
 * the suite picked, and the suite's current version grades the answers.
 * The execution, cost caps, preconditions, background work and cancel are
 * the release evaluation's (`ReleaseEvaluationRunner.startSuite`); this
 * decides what runs and who may run it. A sealed dataset is the held-out
 * test agents are graded on: only admins may run it, as only they may read
 * its cases and per-case results.
 */
export class SuiteEvaluationService {
  constructor(private readonly deps: SuiteEvaluationDeps) {}

  /**
   * The organization's suite's datasets, without the case count of a sealed
   * one for a caller who is not an admin, and the release a run would execute.
   */
  targetOf(suite: EvalSuite, organizationId: string, caller: Pick<SuiteEvaluationCaller, 'admin'>): SuiteEvaluationTarget {
    const datasets = this.deps.suites.listDatasetsInOrg(suite.id, organizationId).map((dataset) => ({
      ...dataset,
      caseCount: dataset.sealed && !caller.admin ? null : dataset.caseCount,
    }));
    const release = currentReleaseOf(this.deps.releases.findByCapabilityIdInOrg(suite.capabilityId, organizationId));
    return { datasets, release: release ? runReleaseOf(release) : null };
  }

  /**
   * Checks the suite can run its datasets for `caller`, then starts the run
   * in the background; see the class description.
   *
   * @throws ReleaseEvaluationMisconfiguredError, PreconditionFailedError,
   *   EvalRunCapacityError or EvalRunsStoppingError as `ReleaseEvaluationRunner.startSuite`.
   */
  async start(
    suiteId: string,
    organizationId: string,
    caller: SuiteEvaluationCaller,
    releaseId?: string,
  ): Promise<SuiteEvaluationRefusal | SuiteEvaluationStarted> {
    const suite = this.deps.suites.findByIdInOrg(suiteId, organizationId);
    if (!suite) return { kind: 'suite-not-found' };
    const version = this.deps.suites.findVersionInOrg(suite.id, suite.currentVersion, organizationId);
    if (!version) return { kind: 'version-not-found' };
    const datasets = this.deps.suites.listDatasetsInOrg(suite.id, organizationId);
    if (datasets.length === 0) return { kind: 'no-datasets' };
    const sealed = datasets.find((dataset) => dataset.sealed);
    if (sealed && !caller.admin) return { kind: 'sealed', datasetName: sealed.name };

    let release: Release | null;
    if (releaseId === undefined) {
      release = currentReleaseOf(this.deps.releases.findByCapabilityIdInOrg(suite.capabilityId, organizationId));
      if (!release) return { kind: 'no-release' };
    } else {
      release = this.deps.releases.findByIdInOrg(releaseId, organizationId);
      if (!release) return { kind: 'release-not-found' };
      // A suite grades its own capability's agent, on its own capability's cases.
      if (release.capabilityId !== suite.capabilityId) return { kind: 'release-mismatch' };
    }

    const { graders } = this.deps;
    const started = await this.deps.runner.startSuite({
      releaseId: release.id,
      suiteId: suite.id,
      suiteVersionId: version.id,
      scorer: `suite v${version.version}`,
      datasetIds: datasets.map((dataset) => dataset.id),
      gradersFor: (signal) => new SuiteCaseGrader(graders.create(version.graderConfig, organizationId, signal), version.passThreshold),
      startedBy: caller.userId,
    }, organizationId);
    if (started.kind === 'already_running') return { kind: 'already-running' };
    return { kind: 'started', release: runReleaseOf(release), runs: started.runs, done: started.done };
  }
}
