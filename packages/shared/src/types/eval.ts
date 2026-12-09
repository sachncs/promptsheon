/** Progress of an eval run: `running`, `passed`, `failed` or `error`. */
export type EvalRunStatus = 'running' | 'passed' | 'failed' | 'error';

/** One evaluation of a release against a dataset, with its score and pass and fail counts. */
export interface EvalRun {
  id: string;
  releaseId: string;
  datasetId: string;
  scorer: string;
  score: number;
  passed: number;
  failed: number;
  total: number;
  status: EvalRunStatus;
  startedAt: string;
  finishedAt: string | null;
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
