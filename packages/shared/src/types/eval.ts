/**
 * Progress of an eval run: `running`, then `passed`, `failed` or `error` (it
 * could not be scored), which judge the release, or `cancelled` (a person
 * stopped it) or `interrupted` (its server stopped), which measured nothing.
 */
export type EvalRunStatus = 'running' | 'passed' | 'failed' | 'error' | 'cancelled' | 'interrupted';

/**
 * Where an eval run's outputs came from: `release` when the product executed
 * the release's own manifest and scored it with the release's scorer,
 * `suite` when it executed the release and graded it with an eval suite's
 * graders and threshold, `external` when a caller supplied the outputs. Only
 * `release` runs can promote or keep a release.
 */
export type EvalRunSource = 'release' | 'external' | 'suite';

/** One evaluation of a release against a dataset, with its score and pass and fail counts. */
export interface EvalRun {
  id: string;
  releaseId: string;
  datasetId: string;
  source: EvalRunSource;
  scorer: string;
  score: number;
  passed: number;
  failed: number;
  total: number;
  status: EvalRunStatus;
  startedAt: string;
  finishedAt: string | null;
  /** The member who started the run; null for the platform's own runs and runs not yet started. */
  startedBy: string | null;
  /** Why the run ended without a score, when it did. */
  error: string | null;
  /**
   * On a run that continues an interrupted one, the run it continues: it
   * started with that run's results and scored only the cases left.
   */
  resumedFrom?: string;
  /** On an interrupted run that was continued, the run that continues it. */
  resumedAs?: string;
  /**
   * When the retention sweep deleted the run's case results, which it keeps
   * the run without; an interrupted run whose results are gone cannot be
   * continued, since what it scored is no longer known.
   */
  resultsPurgedAt?: string;
  /**
   * On a run of a release evaluation that started afresh although the
   * release's latest evaluation was interrupted, why that one could not be
   * continued (so every case was executed, and charged, again).
   */
  freshStartReason?: string;
  /** On a `suite` run, the suite whose graders scored it; absent once the suite is deleted. */
  suiteId?: string;
  /** On a `suite` run, the suite version whose graders and threshold it used. */
  suiteVersionId?: string;
}

/** The outcome of one case within an eval run. */
export interface EvalResult {
  id: string;
  runId: string;
  caseId: string | null;
  seq: number;
  passed: boolean;
  actual: string;
  error: string;
  latencyMs: number;
}

/**
 * An eval run as the run lists give it (`GET /api/eval-runs`): with the names
 * of the capability, release and dataset it evaluated, so a list can name
 * them without reading each one.
 */
export interface EvalRunListItem extends EvalRun {
  capabilityId: string;
  capabilityName: string;
  releaseVersion: number;
  releaseEnvironment: string;
  /** Null when the dataset is gone. */
  datasetName: string | null;
  /** Whether the dataset's cases and results are for admins only. */
  datasetSealed: boolean;
  /** On a `suite` run whose suite still exists, the suite's name. */
  suiteName?: string;
}

/** The dataset case a result scored, as it reads now. */
export interface EvalResultCase {
  inputs: string;
  expected: string;
  description: string;
}

/**
 * A case result with the case it scored (`GET /api/eval-runs/:id/results`);
 * `case` is null when the case was removed from its dataset since.
 */
export interface EvalResultWithCase extends EvalResult {
  case: EvalResultCase | null;
}
