import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  EvalSuite,
  EvalSuiteVersion,
  EvalSuiteRun,
  EvalSuiteRunStatus,
  EvalSuiteTrialResult,
  GraderSpec,
  SuiteRunSubject,
  CalibrationPair,
} from '@promptsheon/shared';
import { z } from 'zod';
import { SQL_NOW } from './sql-time.js';

const PlannedCaseIdsSchema = z.array(z.string().min(1));
const SuppliedTrialsSchema = z.array(z.record(z.string(), z.unknown()));

interface SuiteRow {
  id: string;
  capability_id: string;
  repository_id: string | null;
  name: string;
  description: string | null;
  current_version: number;
  pass_threshold: number;
  borderline_band: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface VersionRow {
  id: string;
  suite_id: string;
  version: number;
  grader_config: string;
  pass_threshold: number;
  borderline_band: number;
  k: number;
  n: number;
  notes: string | null;
  created_by: string;
  created_at: string;
}

interface SuiteRunRow {
  id: string;
  suite_id: string;
  suite_version_id: string;
  n: number;
  k: number;
  pass_at_k: number;
  pass_hat_k: number;
  raw_score: number;
  passed: number;
  borderline_count: number;
  status: EvalSuiteRunStatus;
  started_at: string;
  finished_at: string | null;
  error: string | null;
  subject_hash: string | null;
  dataset_id: string | null;
  started_by: string | null;
  planned_case_ids: string | null;
  attempt: number;
  completed_trials: number;
  keeps_supplied_trials: number;
  results_purged_at: string | null;
}

interface SuiteTrialResultRow {
  id: string;
  run_id: string;
  seq: number;
  case_id: string;
  passed: number;
  weighted_score: number;
  trial_json: string;
  grader_result_json: string;
}

function toRun(row: SuiteRunRow): EvalSuiteRun {
  return {
    id: row.id,
    suiteId: row.suite_id,
    suiteVersionId: row.suite_version_id,
    n: row.n,
    k: row.k,
    passAtK: row.pass_at_k,
    passHatK: row.pass_hat_k,
    rawScore: row.raw_score,
    passed: Boolean(row.passed),
    borderlineCount: row.borderline_count,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
    subjectHash: row.subject_hash,
    datasetId: row.dataset_id,
    startedBy: row.started_by,
    completedTrials: row.completed_trials,
    resumable: row.results_purged_at === null && (row.planned_case_ids !== null || row.keeps_supplied_trials === 1),
    ...(row.results_purged_at ? { resultsPurgedAt: row.results_purged_at } : {}),
  };
}

/**
 * A run's columns plus how many trials it graded so far and whether it keeps
 * the trials its caller supplied, for `FROM eval_suite_runs r`.
 */
const RUN_COLUMNS = `r.*, (SELECT COUNT(*) FROM eval_suite_trial_results t WHERE t.run_id = r.id) AS completed_trials,
  EXISTS (SELECT 1 FROM eval_suite_run_supplied_trials st WHERE st.run_id = r.id) AS keeps_supplied_trials`;

function toTrialResult(row: SuiteTrialResultRow): EvalSuiteTrialResult {
  return {
    id: row.id,
    runId: row.run_id,
    seq: row.seq,
    caseId: row.case_id,
    passed: Boolean(row.passed),
    weightedScore: row.weighted_score,
    trial: JSON.parse(row.trial_json) as Record<string, unknown>,
    graderResult: JSON.parse(row.grader_result_json) as Record<string, unknown>,
  };
}

function toSuite(row: SuiteRow): EvalSuite {
  return {
    id: row.id,
    capabilityId: row.capability_id,
    repositoryId: row.repository_id,
    name: row.name,
    description: row.description,
    currentVersion: row.current_version,
    passThreshold: row.pass_threshold,
    borderlineBand: row.borderline_band,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toVersion(row: VersionRow): EvalSuiteVersion {
  return {
    id: row.id,
    suiteId: row.suite_id,
    version: row.version,
    graderConfig: JSON.parse(row.grader_config) as EvalSuiteVersion['graderConfig'],
    passThreshold: row.pass_threshold,
    borderlineBand: row.borderline_band,
    k: row.k,
    n: row.n,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/** A dataset a suite runs, as stored: with its case count, which callers withhold where a reader may not see it. */
export interface SuiteDatasetRecord {
  id: string;
  name: string;
  sealed: boolean;
  caseCount: number;
}

/** How setting a suite's datasets went: set, or which dataset it refused and why. */
export type SuiteDatasetsChange =
  | { kind: 'set' }
  | { kind: 'suite-not-found' }
  | { kind: 'dataset-not-found'; datasetId: string }
  | { kind: 'dataset-mismatch'; datasetId: string };

/**
 * SQLite repository for evaluation suites, their immutable versions and runs, scoped to an
 * organization through the capability chain.
 */
export class EvalSuiteRepo {
  constructor(private db: Database.Database) {}

  private capabilityScope(): string {
    return `
      JOIN capabilities c ON c.id = s.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE w.org_id = ?`;
  }

  listInOrg(organizationId: string, capabilityId?: string): EvalSuite[] {
    const capabilityFilter = capabilityId ? ' AND s.capability_id = ?' : '';
    const params = capabilityId ? [organizationId, capabilityId] : [organizationId];
    const rows = this.db
      .prepare(
        `SELECT s.* FROM eval_suites s
         ${this.capabilityScope()}${capabilityFilter}
         ORDER BY s.created_at DESC`,
      )
      .all(...params) as SuiteRow[];
    return rows.map(toSuite);
  }

  listForRepositoryInOrg(repositoryId: string, organizationId: string): EvalSuite[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM eval_suites s
         ${this.capabilityScope()} AND s.repository_id = ?
         ORDER BY s.created_at DESC`,
      )
      .all(organizationId, repositoryId) as SuiteRow[];
    return rows.map(toSuite);
  }

  private findById(id: string): EvalSuite | null {
    const row = this.db
      .prepare('SELECT * FROM eval_suites WHERE id = ?')
      .get(id) as SuiteRow | undefined;
    return row ? toSuite(row) : null;
  }

  findByIdInOrg(id: string, organizationId: string): EvalSuite | null {
    const row = this.db
      .prepare(
        `SELECT s.* FROM eval_suites s
         ${this.capabilityScope()} AND s.id = ?`,
      )
      .get(organizationId, id) as SuiteRow | undefined;
    return row ? toSuite(row) : null;
  }

  capabilityBelongsToOrg(capabilityId: string, organizationId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS present FROM capabilities c
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE c.id = ? AND w.org_id = ?`,
      )
      .get(capabilityId, organizationId) as { present: number } | undefined;
    return row !== undefined;
  }

  repositoryBelongsToOrg(repositoryId: string, organizationId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS present FROM repositories r
         JOIN workspaces w ON w.id = r.workspace_id
         WHERE r.id = ? AND w.org_id = ?`,
      )
      .get(repositoryId, organizationId) as { present: number } | undefined;
    return row !== undefined;
  }

  createInOrg(input: {
    capabilityId: string;
    repositoryId: string | null;
    name: string;
    description: string | null;
    passThreshold: number;
    borderlineBand: number;
    createdBy: string;
    initialGraders: GraderSpec[];
    notes: string | null;
  }, organizationId: string): { suite: EvalSuite; version: EvalSuiteVersion } | null {
    if (!this.capabilityBelongsToOrg(input.capabilityId, organizationId)) return null;
    if (input.repositoryId && !this.repositoryBelongsToOrg(input.repositoryId, organizationId)) return null;
    return this.insert(input);
  }

  private insert(input: {
    capabilityId: string;
    repositoryId: string | null;
    name: string;
    description: string | null;
    passThreshold: number;
    borderlineBand: number;
    createdBy: string;
    initialGraders: GraderSpec[];
    notes: string | null;
  }): { suite: EvalSuite; version: EvalSuiteVersion } {
    const id = randomUUID();
    const versionId = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO eval_suites (id, capability_id, repository_id, name, description,
            current_version, pass_threshold, borderline_band, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.capabilityId,
        input.repositoryId,
        input.name,
        input.description,
        1,
        input.passThreshold,
        input.borderlineBand,
        input.createdBy,
        now,
        now,
      );
    this.db
      .prepare(
        `INSERT INTO eval_suite_versions (id, suite_id, version, grader_config,
            pass_threshold, borderline_band, k, n, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        versionId,
        id,
        1,
        JSON.stringify(input.initialGraders),
        input.passThreshold,
        input.borderlineBand,
        1,
        1,
        input.notes,
        input.createdBy,
        now,
      );
    return {
      suite: this.findById(id)!,
      version: this.findVersionById(versionId)!,
    };
  }

  listVersions(suiteId: string): EvalSuiteVersion[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM eval_suite_versions WHERE suite_id = ? ORDER BY version DESC',
      )
      .all(suiteId) as VersionRow[];
    return rows.map(toVersion);
  }

  private findVersionById(id: string): EvalSuiteVersion | null {
    const row = this.db
      .prepare('SELECT * FROM eval_suite_versions WHERE id = ?')
      .get(id) as VersionRow | undefined;
    return row ? toVersion(row) : null;
  }

  findVersionByIdInOrg(id: string, organizationId: string): EvalSuiteVersion | null {
    const row = this.db
      .prepare(
        `SELECT v.* FROM eval_suite_versions v
         JOIN eval_suites s ON s.id = v.suite_id
         ${this.capabilityScope()} AND v.id = ?`,
      )
      .get(organizationId, id) as VersionRow | undefined;
    return row ? toVersion(row) : null;
  }

  findVersionInOrg(suiteId: string, version: number, organizationId: string): EvalSuiteVersion | null {
    const row = this.db
      .prepare(
        `SELECT v.* FROM eval_suite_versions v
         JOIN eval_suites s ON s.id = v.suite_id
         ${this.capabilityScope()} AND s.id = ? AND v.version = ?`,
      )
      .get(organizationId, suiteId, version) as VersionRow | undefined;
    return row ? toVersion(row) : null;
  }

  /**
   * The datasets the organization's suite runs, in the order they were
   * picked, each with how many cases it has; empty for another
   * organization's suite.
   */
  listDatasetsInOrg(suiteId: string, organizationId: string): SuiteDatasetRecord[] {
    return (this.db.prepare(
      `SELECT d.id AS id, d.name AS name, d.sealed AS sealed,
         (SELECT COUNT(*) FROM dataset_cases dc WHERE dc.dataset_id = d.id) AS case_count
       FROM eval_suite_datasets sd
       JOIN datasets d ON d.id = sd.dataset_id
       JOIN eval_suites s ON s.id = sd.suite_id
       ${this.capabilityScope()} AND s.id = ?
       ORDER BY sd.position`,
    ).all(organizationId, suiteId) as Array<{ id: string; name: string; sealed: number; case_count: number }>)
      .map((row) => ({ id: row.id, name: row.name, sealed: row.sealed === 1, caseCount: row.case_count }));
  }

  /**
   * Replaces the datasets the organization's suite runs with `datasetIds`,
   * in that order. Each must be a dataset of the suite's own capability, so
   * a suite only ever runs cases written for the agent it grades; nothing
   * changes when one is not.
   */
  setDatasetsInOrg(suiteId: string, datasetIds: readonly string[], organizationId: string): SuiteDatasetsChange {
    return this.db.transaction((): SuiteDatasetsChange => {
      const suite = this.findByIdInOrg(suiteId, organizationId);
      if (!suite) return { kind: 'suite-not-found' };
      const capabilityOf = this.db.prepare(
        `SELECT d.capability_id AS capability_id FROM datasets d
         JOIN capabilities c ON c.id = d.capability_id
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE d.id = ? AND w.org_id = ?`,
      );
      for (const datasetId of datasetIds) {
        const row = capabilityOf.get(datasetId, organizationId) as { capability_id: string } | undefined;
        if (!row) return { kind: 'dataset-not-found', datasetId };
        if (row.capability_id !== suite.capabilityId) return { kind: 'dataset-mismatch', datasetId };
      }
      this.db.prepare('DELETE FROM eval_suite_datasets WHERE suite_id = ?').run(suiteId);
      const insert = this.db.prepare('INSERT INTO eval_suite_datasets (suite_id, dataset_id, position) VALUES (?, ?, ?)');
      datasetIds.forEach((datasetId, position) => insert.run(suiteId, datasetId, position));
      return { kind: 'set' };
    }).immediate();
  }

  /**
   * Records a run as running, started by `startedBy` (null for the platform's
   * own), its heartbeat fresh, as its first attempt. `plannedCaseIds` names
   * the dataset case of each trial when the trials can be produced again;
   * `suppliedTrials` keeps the trials a caller supplied until the run ends.
   * Either makes the run resumable. The run and its trials are one write.
   */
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
    suppliedTrials?: ReadonlyArray<Record<string, unknown>>;
  }): void {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO eval_suite_runs
          (id, suite_id, suite_version_id, n, k, status, started_at, subject_hash, dataset_id, started_by, heartbeat_at, planned_case_ids)
        VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
      `).run(
        input.id, input.suiteId, input.suiteVersionId, input.n, input.k, input.startedAt,
        input.subject?.hash ?? null, input.subject?.datasetId ?? null, input.startedBy ?? null, input.startedAt,
        input.plannedCaseIds ? JSON.stringify(input.plannedCaseIds) : null,
      );
      if (input.suppliedTrials) {
        this.db.prepare('INSERT INTO eval_suite_run_supplied_trials (run_id, trials_json) VALUES (?, ?)')
          .run(input.id, JSON.stringify(input.suppliedTrials));
      }
    })();
  }

  /**
   * Records a graded trial, only while the run runs under `attempt` (any
   * attempt when omitted); false when it does not, so a server still working
   * on an ended or resumed attempt records nothing.
   */
  addTrialResult(input: {
    runId: string;
    attempt?: number;
    seq: number;
    caseId: string;
    passed: boolean;
    weightedScore: number;
    trial: Record<string, unknown>;
    graderResult: Record<string, unknown>;
  }): boolean {
    return this.db.prepare(`
      INSERT INTO eval_suite_trial_results
        (id, run_id, seq, case_id, passed, weighted_score, trial_json, grader_result_json)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM eval_suite_runs WHERE id = ? AND status = 'running' AND attempt = COALESCE(?, attempt))
    `).run(
      randomUUID(), input.runId, input.seq, input.caseId, input.passed ? 1 : 0,
      input.weightedScore, JSON.stringify(input.trial), JSON.stringify(input.graderResult),
      input.runId, input.attempt ?? null,
    ).changes > 0;
  }

  /** Records a running run's scores as completed, only under `attempt` when given; false when it had ended. */
  finishRun(input: {
    id: string;
    attempt?: number;
    passAtK: number;
    passHatK: number;
    rawScore: number;
    passed: boolean;
    borderlineCount: number;
    finishedAt: string;
  }): boolean {
    return this.db.prepare(`
      UPDATE eval_suite_runs
      SET pass_at_k = ?, pass_hat_k = ?, raw_score = ?, passed = ?, borderline_count = ?,
          status = 'completed', finished_at = ?, error = NULL
      WHERE id = ? AND status = 'running' AND attempt = COALESCE(?, attempt)
    `).run(
      input.passAtK, input.passHatK, input.rawScore, input.passed ? 1 : 0, input.borderlineCount, input.finishedAt,
      input.id, input.attempt ?? null,
    ).changes > 0 && this.dropSuppliedTrials(input.id);
  }

  /** Ends a running run as failed, only under `attempt` when given; false when it had already ended (say, cancelled). */
  failRun(id: string, error: string, attempt?: number, finishedAt = new Date().toISOString()): boolean {
    return this.endRun(id, 'failed', error, finishedAt, attempt);
  }

  /** Ends a running run as cancelled, whichever attempt works on it; false when it had already ended. */
  cancelRun(id: string, reason: string, finishedAt = new Date().toISOString()): boolean {
    return this.endRun(id, 'cancelled', reason, finishedAt);
  }

  /** Refreshes a running run's heartbeat, only under `attempt` when given; false when it no longer runs (under it). */
  heartbeatRun(id: string, attempt?: number, at = new Date().toISOString()): boolean {
    return this.db.prepare(`UPDATE eval_suite_runs SET heartbeat_at = ?
      WHERE id = ? AND status = 'running' AND attempt = COALESCE(?, attempt)`).run(at, id, attempt ?? null).changes > 0;
  }

  /** Whether the run still runs, under `attempt` when given; a read, cheap enough to check every second. */
  isRunRunning(id: string, attempt?: number): boolean {
    return this.db.prepare(`SELECT 1 FROM eval_suite_runs WHERE id = ? AND status = 'running' AND attempt = COALESCE(?, attempt)`)
      .get(id, attempt ?? null) !== undefined;
  }

  /** Ends a running run as interrupted, its server having stopped, only under `attempt` when given; false when it had already ended. */
  interruptRun(id: string, error: string, attempt?: number, finishedAt = new Date().toISOString()): boolean {
    return this.endRun(id, 'interrupted', error, finishedAt, attempt);
  }

  /**
   * Takes an interrupted run back to running as its next attempt, its
   * heartbeat fresh and its end cleared. Returns the new attempt, or null
   * when the run is not interrupted (another request resumed it first) or
   * the retention sweep deleted the trials it graded.
   */
  resumeRun(id: string, at = new Date().toISOString()): number | null {
    const row = this.db.prepare(`
      UPDATE eval_suite_runs
      SET status = 'running', attempt = attempt + 1, heartbeat_at = ?, finished_at = NULL, error = NULL
      WHERE id = ? AND status = 'interrupted' AND results_purged_at IS NULL
      RETURNING attempt
    `).get(at, id) as { attempt: number } | undefined;
    return row?.attempt ?? null;
  }

  /** The dataset case of each of the run's trials, in order, or null when the run's trials cannot be produced again. */
  plannedCaseIds(id: string): string[] | null {
    const row = this.db.prepare('SELECT planned_case_ids FROM eval_suite_runs WHERE id = ?').get(id) as { planned_case_ids: string | null } | undefined;
    if (!row?.planned_case_ids) return null;
    return PlannedCaseIdsSchema.parse(JSON.parse(row.planned_case_ids));
  }

  /** Ends as interrupted every running run whose heartbeat is older than `staleBefore`; returns how many. */
  failInterrupted(staleBefore: string, error: string, finishedAt = new Date().toISOString()): number {
    return this.db.prepare(`
      UPDATE eval_suite_runs SET status = 'interrupted', finished_at = ?, error = ?
      WHERE status = 'running' AND heartbeat_at IS NOT NULL AND heartbeat_at < ?
    `).run(finishedAt, error, staleBefore).changes;
  }

  /**
   * The trials the caller supplied to the organization's run, in order, while
   * the run keeps them; null when it never kept them, no longer does, or the
   * organization has no such run.
   */
  suppliedTrialsInOrg(id: string, organizationId: string): Array<Record<string, unknown>> | null {
    const row = this.db.prepare(`
      SELECT st.trials_json FROM eval_suite_run_supplied_trials st
      JOIN eval_suite_runs r ON r.id = st.run_id
      JOIN eval_suites s ON s.id = r.suite_id
      JOIN capabilities c ON c.id = s.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE st.run_id = ? AND w.org_id = ?
    `).get(id, organizationId) as { trials_json: string } | undefined;
    return row ? SuppliedTrialsSchema.parse(JSON.parse(row.trials_json)) : null;
  }

  private endRun(id: string, status: 'failed' | 'cancelled' | 'interrupted', error: string, finishedAt: string, attempt?: number): boolean {
    const ended = this.db.prepare(`
      UPDATE eval_suite_runs SET status = ?, finished_at = ?, error = ?
      WHERE id = ? AND status = 'running' AND attempt = COALESCE(?, attempt)
    `).run(status, finishedAt, error.slice(0, 2000), id, attempt ?? null).changes > 0;
    // An interrupted run keeps its supplied trials so it can be resumed; any other end never runs again.
    return ended && (status === 'interrupted' || this.dropSuppliedTrials(id));
  }

  /** Forgets the trials a caller supplied to a run that ended for good; always true. */
  private dropSuppliedTrials(id: string): true {
    this.db.prepare('DELETE FROM eval_suite_run_supplied_trials WHERE run_id = ?').run(id);
    return true;
  }

  listRunsInOrg(suiteId: string, organizationId: string): EvalSuiteRun[] {
    return (this.db.prepare(`
      SELECT ${RUN_COLUMNS} FROM eval_suite_runs r
      JOIN eval_suites s ON s.id = r.suite_id
      JOIN capabilities c ON c.id = s.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE r.suite_id = ? AND w.org_id = ?
      ORDER BY r.started_at DESC
    `).all(suiteId, organizationId) as SuiteRunRow[]).map(toRun);
  }

  findRunInOrg(id: string, organizationId: string): EvalSuiteRun | null {
    const row = this.db.prepare(`
      SELECT ${RUN_COLUMNS} FROM eval_suite_runs r
      JOIN eval_suites s ON s.id = r.suite_id
      JOIN capabilities c ON c.id = s.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE r.id = ? AND w.org_id = ?
    `).get(id, organizationId) as SuiteRunRow | undefined;
    return row ? toRun(row) : null;
  }

  listTrialResults(runId: string): EvalSuiteTrialResult[] {
    return (this.db.prepare(
      'SELECT * FROM eval_suite_trial_results WHERE run_id = ? ORDER BY seq',
    ).all(runId) as SuiteTrialResultRow[]).map(toTrialResult);
  }
}

interface ReviewRow {
  id: string;
  case_id: string;
  suite_id: string;
  suite_run_id: string | null;
  submitted_at: string;
  reviewer_id: string | null;
  decided_at: string | null;
  decision: 'approve' | 'reject' | null;
  notes: string | null;
}

/**
 * SQL condition true when the suite run whose id is `runId` (an SQL
 * expression) executed the cases of a sealed dataset, or of one no longer
 * found. Every member reads the review queue, so such a run's trials are
 * neither queued nor, if queued before this rule, listed.
 */
function sealedRun(runId: string): string {
  return `EXISTS (
    SELECT 1 FROM eval_suite_runs r LEFT JOIN datasets d ON d.id = r.dataset_id
    WHERE r.id = ${runId} AND r.dataset_id IS NOT NULL AND COALESCE(d.sealed, 1) = 1
  )`;
}

/** SQLite repository for the `human_review_queue` table, using prepared statements. */
export class HumanReviewRepo {
  constructor(private db: Database.Database) {}

  listOpenInOrg(organizationId: string): ReviewRow[] {
    return this.db
      .prepare(
        `SELECT h.* FROM human_review_queue h
         JOIN eval_suites s ON s.id = h.suite_id
         JOIN capabilities c ON c.id = s.capability_id
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE h.decided_at IS NULL AND w.org_id = ? AND NOT ${sealedRun('h.suite_run_id')}
         ORDER BY h.submitted_at ASC`,
      )
      .all(organizationId) as ReviewRow[];
  }

  /**
   * Queues a case a suite run graded for people to label. Every member of
   * the organization reads the queue, so the cases of a run that executed a
   * sealed dataset (or one no longer found) are never queued: their outputs
   * and verdicts are for admins only. Null when nothing was queued.
   */
  enqueue(caseId: string, suiteId: string, suiteRunId: string | null): ReviewRow | null {
    const id = randomUUID();
    const queued = this.db
      .prepare(
        `INSERT INTO human_review_queue (id, case_id, suite_id, suite_run_id, submitted_at)
         SELECT ?, ?, ?, ?, ${SQL_NOW}
         WHERE NOT ${sealedRun('?')}`,
      )
      .run(id, caseId, suiteId, suiteRunId, suiteRunId);
    if (queued.changes === 0) return null;
    return {
      id,
      case_id: caseId,
      suite_id: suiteId,
      suite_run_id: suiteRunId,
      submitted_at: new Date().toISOString(),
      reviewer_id: null,
      decided_at: null,
      decision: null,
      notes: null,
    };
  }

  decideInOrg(id: string, organizationId: string, reviewerId: string, decision: 'approve' | 'reject', notes: string | null): ReviewRow | null {
    const result = this.db
      .prepare(
        `UPDATE human_review_queue
         SET reviewer_id = ?, decided_at = ?, decision = ?, notes = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM eval_suites s
           JOIN capabilities c ON c.id = s.capability_id
           JOIN projects p ON p.id = c.project_id
           JOIN workspaces w ON w.id = p.workspace_id
           WHERE s.id = human_review_queue.suite_id AND w.org_id = ?
         )`,
      )
      .run(reviewerId, new Date().toISOString(), decision, notes, id, organizationId);
    return result.changes > 0 ? this.findById(id) : null;
  }

  findById(id: string): ReviewRow | null {
    return (this.db
      .prepare('SELECT * FROM human_review_queue WHERE id = ?')
      .get(id) as ReviewRow | undefined) ?? null;
  }

  /**
   * Every decided review of the suite paired with the suite's verdict on the
   * same trial: a person's approval is a pass. When a run graded the case
   * more than once, the suite passed it only if every trial passed.
   */
  labelledTrialsInOrg(suiteId: string, organizationId: string): CalibrationPair[] {
    const rows = this.db.prepare(
      `SELECT h.decision AS decision, MIN(t.passed) AS judge
       FROM human_review_queue h
       JOIN eval_suite_trial_results t ON t.run_id = h.suite_run_id AND t.case_id = h.case_id
       JOIN eval_suites s ON s.id = h.suite_id
       JOIN capabilities c ON c.id = s.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE h.suite_id = ? AND w.org_id = ? AND h.decision IS NOT NULL
       GROUP BY h.id
       ORDER BY h.decided_at`,
    ).all(suiteId, organizationId) as Array<{ decision: 'approve' | 'reject'; judge: number }>;
    return rows.map((row) => ({ human: row.decision === 'approve', judge: row.judge === 1 }));
  }

  /**
   * Queues up to `count` cases of a finished run for people to label, drawn
   * at random rather than from the borderline cases, so the labels measure
   * the judge on the cases it meets. Cases of the run already queued are
   * skipped, as are all of a run on a sealed dataset (see {@link enqueue}).
   * Returns how many were queued, or null when the run is not the
   * organization's.
   */
  sampleRunForLabelsInOrg(runId: string, organizationId: string, count: number): number | null {
    const run = this.db.prepare(
      `SELECT r.suite_id AS suite_id FROM eval_suite_runs r
       JOIN eval_suites s ON s.id = r.suite_id
       JOIN capabilities c ON c.id = s.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.id = ? AND w.org_id = ? AND r.status = 'completed'`,
    ).get(runId, organizationId) as { suite_id: string } | undefined;
    if (!run) return null;
    // Trial ids are random UUIDs, so ordering by them draws a uniform sample.
    const cases = this.db.prepare(
      `SELECT DISTINCT t.case_id AS case_id FROM eval_suite_trial_results t
       WHERE t.run_id = ? AND NOT EXISTS (
         SELECT 1 FROM human_review_queue h WHERE h.suite_run_id = t.run_id AND h.case_id = t.case_id
       )
       ORDER BY t.id
       LIMIT ?`,
    ).all(runId, count) as Array<{ case_id: string }>;
    const queue = this.db.transaction(() => cases.filter(({ case_id: caseId }) => this.enqueue(caseId, run.suite_id, runId) !== null).length);
    return queue();
  }

  /**
   * The suite's open reviews with the output to judge and never the
   * suite's verdict, so a person labels the output rather than agreeing
   * with the judge.
   */
  listOpenBlindInOrg(suiteId: string, organizationId: string): BlindReview[] {
    return (this.db.prepare(
      `SELECT h.id AS id, h.case_id AS case_id, h.suite_run_id AS run_id,
              substr(COALESCE(json_extract(t.trial_json, '$.output'), ''), 1, ${BLIND_OUTPUT_LIMIT}) AS output
       FROM human_review_queue h
       JOIN eval_suite_trial_results t ON t.run_id = h.suite_run_id AND t.case_id = h.case_id
       JOIN eval_suites s ON s.id = h.suite_id
       JOIN capabilities c ON c.id = s.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE h.suite_id = ? AND w.org_id = ? AND h.decided_at IS NULL AND NOT ${sealedRun('h.suite_run_id')}
       GROUP BY h.id
       ORDER BY h.submitted_at`,
    ).all(suiteId, organizationId) as Array<{ id: string; case_id: string; run_id: string; output: string }>)
      .map((row) => ({ id: row.id, caseId: row.case_id, runId: row.run_id, output: row.output }));
  }
}

/** Longest output shown to a person labelling a trial. */
const BLIND_OUTPUT_LIMIT = 20_000;

/** An open review as a person labelling it sees it: the output, without the suite's verdict. */
export interface BlindReview {
  id: string;
  caseId: string;
  runId: string;
  output: string;
}
