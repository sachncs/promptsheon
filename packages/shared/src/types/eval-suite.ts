/**
 * EvalSuite — a versioned, threshold-gated collection of eval cases
 * scoped to a capability. A suite has one or more suite versions;
 * each version carries its own grader configuration so a suite
 * can grow without invalidating historical runs.
 */

export interface EvalSuite {
  id: string;
  capabilityId: string;
  repositoryId: string | null;
  name: string;
  description: string | null;
  currentVersion: number;
  passThreshold: number; // 0..1
  borderlineBand: number; // 0..1, default 0.05
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * An immutable version of an evaluation suite: its graders, pass threshold, borderline band and
 * trial counts.
 */
export interface EvalSuiteVersion {
  id: string;
  suiteId: string;
  version: number;
  graderConfig: GraderSpec[];
  passThreshold: number;
  borderlineBand: number;
  k: number;
  n: number;
  notes: string | null;
  createdBy: string;
  createdAt: string;
}

/** The kinds of grader a suite can use. */
export type GraderKind = 'regex_match' | 'schema_state_check' | 'tool_call_assertion' | 'trajectory_match' | 'transcript_diff' | 'llm_rubric';

/** One grader in a suite: its kind, name, weight and configuration. */
export interface GraderSpec {
  kind: GraderKind;
  name: string;
  weight: number;
  config: GraderConfig;
}

/** Configuration of a grader, discriminated by `kind`. */
export type GraderConfig =
  | RegexMatchConfig
  | SchemaStateCheckConfig
  | ToolCallAssertionConfig
  | TrajectoryMatchConfig
  | TranscriptDiffConfig
  | LlmRubricConfig;

/** Passes when a field of the output matches a pattern. */
export interface RegexMatchConfig {
  kind: 'regex_match';
  pattern: string;
  flags?: string;
  field: 'output' | 'transcript' | 'metadata';
}

/** Passes when the output state satisfies a schema or expression. */
export interface SchemaStateCheckConfig {
  kind: 'schema_state_check';
  schema: Record<string, unknown>;
  jqExpr?: string;
  field: 'output' | 'finalState';
}

/** Passes when the run made the asserted tool calls. */
export interface ToolCallAssertionConfig {
  kind: 'tool_call_assertion';
  calls: Array<{
    tool: string;
    argsMatcher: Record<string, unknown>;
    resultMatcher?: Record<string, unknown>;
  }>;
}

/**
 * Scores the tools a run called, in order, against the path it was expected
 * to take: precision and recall of the calls, the order they came in, tools
 * that must never be called and a step budget. See `scoreTrajectory`.
 */
export interface TrajectoryMatchConfig {
  kind: 'trajectory_match';
  expected: string[];
  order: 'exact' | 'in_order' | 'any_order';
  forbidden?: string[];
  maxSteps?: number;
}

/** Passes when the transcript matches a reference transcript. */
export interface TranscriptDiffConfig {
  kind: 'transcript_diff';
  referenceTranscript: string; // base64
  ignoreTimestamps?: boolean;
}

/** Scores the output against a rubric with an LLM judge, optionally anchored by examples. */
export interface LlmRubricConfig {
  kind: 'llm_rubric';
  rubric: string;
  model: string;
  anchors: Array<{ score: number; label: string; description: string }>;
}

/** Run config carries pass@k-style k and n counters. */
export interface EvalSuiteRunInput {
  suiteId: string;
  suiteVersionId?: string;
  releaseId?: string;
  n: number;
  k: number;
  triggeredBy: string;
  reason: 'manual' | 'release.gate' | 'schedule' | 'incident';
}

/**
 * Progress of a suite run: `running`, then `completed`, `failed` (a grader
 * failed), `cancelled` (a person stopped it) or `interrupted` (its server
 * stopped).
 */
export type EvalSuiteRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** Durable summary of one suite execution. */
export interface EvalSuiteRun {
  id: string;
  suiteId: string;
  suiteVersionId: string;
  n: number;
  k: number;
  /** Chance that at least one of `k` trials drawn from the run passes. */
  passAtK: number;
  /** Chance that all `k` trials drawn from the run pass. */
  passHatK: number;
  rawScore: number;
  passed: boolean;
  borderlineCount: number;
  status: EvalSuiteRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /**
   * Hash of the manifest the product executed to produce the run's trials,
   * or null when a caller supplied them. Only a run with a subject is
   * evidence about a particular agent.
   */
  subjectHash: string | null;
  /** The dataset whose cases the subject was executed on, or null with no subject. */
  datasetId: string | null;
  /** The member who started the run, or null for a run of the platform's own. */
  startedBy: string | null;
  /** Trials graded so far, out of `n`. */
  completedTrials: number;
  /**
   * Whether the run's trials can be produced again, so once interrupted it
   * can be resumed from the trials it graded: it executed a manifest on a
   * dataset's cases, or it keeps the trials its caller supplied. Supplied
   * trials are dropped once the run completes, fails or is cancelled, and a
   * run started before they were kept cannot be resumed, nor can one whose
   * graded trials the retention sweep deleted.
   */
  resumable: boolean;
  /**
   * When the retention sweep deleted the run's graded trials, which it keeps
   * the run without; an interrupted run whose trials are gone cannot be
   * resumed, since what it graded is no longer known.
   */
  resultsPurgedAt?: string;
}

/**
 * A dataset an eval suite runs: running the suite executes the capability's
 * current release on each of its cases. `caseCount` is null for a sealed
 * dataset read by a member who is not an admin: its cases are theirs to
 * neither run nor count.
 */
export interface SuiteDataset {
  id: string;
  name: string;
  sealed: boolean;
  caseCount: number | null;
}

/**
 * The release a suite's dataset run executes: the capability's current
 * version, its newest release that was not rolled back.
 */
export interface SuiteRunRelease {
  id: string;
  capabilityVersion: number;
  environment: string;
  status: string;
}

/** The manifest a suite run's trials came from, and the dataset whose cases it ran. */
export interface SuiteRunSubject {
  hash: string;
  datasetId: string;
}

/** Persisted result for one trial in a suite run. */
export interface EvalSuiteTrialResult {
  id: string;
  runId: string;
  seq: number;
  caseId: string;
  passed: boolean;
  weightedScore: number;
  trial: Record<string, unknown>;
  graderResult: Record<string, unknown>;
}
