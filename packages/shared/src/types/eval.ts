/**
 * Progress of an eval run: `running`, then `passed`, `failed` or `error` (it
 * could not be scored), which judge the release, or `cancelled` (a person
 * stopped it) or `interrupted` (its server stopped), which measured nothing.
 */
export type EvalRunStatus = 'running' | 'passed' | 'failed' | 'error' | 'cancelled' | 'interrupted';

/**
 * Where an eval run's outputs came from: `release` when the product executed
 * the release's own manifest, `external` when a caller supplied them. Only
 * `release` runs can promote or keep a release.
 */
export type EvalRunSource = 'release' | 'external';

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
