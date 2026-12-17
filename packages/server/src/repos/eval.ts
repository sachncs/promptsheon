import type { EvalRun, EvalRunListItem, EvalRunSource, EvalRunStatus, EvalResult, EvalResultWithCase } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { camelize } from './base.js';

const PlannedCaseIdsSchema = z.array(z.string().min(1));

interface RunRow {
  id: string;
  release_id: string;
  dataset_id: string;
  source: EvalRunSource | null;
  scorer: string;
  score: number;
  passed: number;
  failed: number;
  total: number;
  status: EvalRunStatus;
  started_at: string;
  finished_at: string | null;
  started_by: string | null;
  error: string | null;
  planned_case_ids: string | null;
  evaluation_id: string | null;
  resumed_from: string | null;
  resumed_as: string | null;
  results_purged_at: string | null;
  fresh_start_reason: string | null;
  suite_id: string | null;
  suite_version_id: string | null;
}

/** A stored source as a run's; rows of unknown origin are treated as external, so they can never promote a release. */
function sourceOf(stored: EvalRunSource | null): EvalRunSource {
  return stored === 'release' || stored === 'suite' ? stored : 'external';
}

function toRun(row: RunRow): EvalRun {
  return {
    id: row.id,
    releaseId: row.release_id,
    datasetId: row.dataset_id,
    source: sourceOf(row.source),
    scorer: row.scorer,
    score: row.score,
    passed: row.passed,
    failed: row.failed,
    total: row.total,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    startedBy: row.started_by,
    error: row.error,
    ...(row.resumed_from ? { resumedFrom: row.resumed_from } : {}),
    ...(row.resumed_as ? { resumedAs: row.resumed_as } : {}),
    ...(row.results_purged_at ? { resultsPurgedAt: row.results_purged_at } : {}),
    ...(row.fresh_start_reason ? { freshStartReason: row.fresh_start_reason } : {}),
    ...(row.suite_id ? { suiteId: row.suite_id } : {}),
    ...(row.suite_version_id ? { suiteVersionId: row.suite_version_id } : {}),
  };
}

/** What the repository records with a new run besides what a caller may give. */
interface RunRecord {
  releaseId: string;
  datasetId: string;
  scorer: string;
  source: EvalRunSource;
  startedBy: string | null;
  /** Whether a server works on it from the start, so its heartbeat starts fresh. */
  working: boolean;
  total?: number;
  plannedCaseIds?: readonly string[] | null;
  evaluationId?: string | null;
  resumedFrom?: string | null;
  suiteId?: string | null;
  suiteVersionId?: string | null;
}

/** Thrown inside a transaction to roll it back when a continuation cannot be claimed. */
class ContinuationRefused extends Error {}

/** Ends a run that measured nothing: a person stopped it, or its server did. */
type UnmeasuredEnd = Extract<EvalRunStatus, 'cancelled' | 'interrupted'>;

/** Scopes `er` (eval_runs) to an organization through its release. */
const ORG_SCOPE = `JOIN releases r ON r.id = er.release_id
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id`;

/** Columns a listed run carries besides its own: what it evaluated, by name. */
const LISTING_COLUMNS = `er.*, c.id AS listed_capability_id, c.name AS listed_capability_name,
       r.capability_version AS listed_release_version, r.environment AS listed_release_environment,
       d.name AS listed_dataset_name, d.sealed AS listed_dataset_sealed, es.name AS listed_suite_name`;

/** Joins a listed run's dataset and suite, both of which may be gone; follows {@link ORG_SCOPE}. */
const LISTING_JOINS = `LEFT JOIN datasets d ON d.id = er.dataset_id
       LEFT JOIN eval_suites es ON es.id = er.suite_id`;

interface ListedRunRow extends RunRow {
  listed_capability_id: string;
  listed_capability_name: string;
  listed_release_version: number;
  listed_release_environment: string;
  listed_dataset_name: string | null;
  listed_dataset_sealed: number | null;
  listed_suite_name: string | null;
}

function toListedRun(row: ListedRunRow): EvalRunListItem {
  return {
    ...toRun(row),
    capabilityId: row.listed_capability_id,
    capabilityName: row.listed_capability_name,
    releaseVersion: row.listed_release_version,
    releaseEnvironment: row.listed_release_environment,
    datasetName: row.listed_dataset_name,
    datasetSealed: row.listed_dataset_sealed === 1,
    ...(row.listed_suite_name !== null ? { suiteName: row.listed_suite_name } : {}),
  };
}

interface ResultCaseColumns {
  case_inputs: string | null;
  case_expected: string | null;
  case_description: string | null;
}

function toResult(row: Record<string, unknown>): EvalResult {
  const value = camelize(row);
  return { ...value, passed: Boolean(value['passed']) } as unknown as EvalResult;
}

/** SQLite repository for the `eval_runs` table, using prepared statements. */
export class EvalRepo {
  constructor(private db: Database.Database) {}

  findRunById(id: string): EvalRun | null {
    const row = this.db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  findRunByIdInOrg(id: string, organizationId: string): EvalRun | null {
    const row = this.db.prepare(
      `SELECT er.* FROM eval_runs er ${ORG_SCOPE}
       WHERE er.id = ? AND w.org_id = ?`,
    ).get(id, organizationId) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  findRunsByReleaseId(releaseId: string): EvalRun[] {
    return this.db.prepare('SELECT * FROM eval_runs WHERE release_id = ? ORDER BY started_at DESC')
      .all(releaseId).map((row) => toRun(row as RunRow));
  }

  findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[] {
    return this.db.prepare(
      `SELECT er.* FROM eval_runs er ${ORG_SCOPE}
       WHERE er.release_id = ? AND w.org_id = ?
       ORDER BY er.started_at DESC`,
    ).all(releaseId, organizationId).map((row) => toRun(row as RunRow));
  }

  /** The organization's runs, newest first, each with the names of what it evaluated. */
  listInOrg(organizationId: string, opts: { page: number; pageSize: number }): { items: EvalRunListItem[]; total: number } {
    const scope = `FROM eval_runs er ${ORG_SCOPE} ${LISTING_JOINS} WHERE w.org_id = ?`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS count ${scope}`).get(organizationId) as { count: number }).count;
    const items = this.db.prepare(`SELECT ${LISTING_COLUMNS} ${scope} ORDER BY er.started_at DESC LIMIT ? OFFSET ?`)
      .all(organizationId, opts.pageSize, (opts.page - 1) * opts.pageSize)
      .map((row) => toListedRun(row as ListedRunRow));
    return { items, total };
  }

  /** Every run of the organization's release `releaseId`, newest first, each with the names of what it evaluated. */
  listForReleaseInOrg(releaseId: string, organizationId: string): EvalRunListItem[] {
    return this.db.prepare(
      `SELECT ${LISTING_COLUMNS} FROM eval_runs er ${ORG_SCOPE} ${LISTING_JOINS}
       WHERE er.release_id = ? AND w.org_id = ?
       ORDER BY er.started_at DESC`,
    ).all(releaseId, organizationId).map((row) => toListedRun(row as ListedRunRow));
  }

  /** Every run the organization's suite `suiteId` graded, newest first, each with the names of what it evaluated. */
  listForSuiteInOrg(suiteId: string, organizationId: string): EvalRunListItem[] {
    return this.db.prepare(
      `SELECT ${LISTING_COLUMNS} FROM eval_runs er ${ORG_SCOPE} ${LISTING_JOINS}
       WHERE er.suite_id = ? AND w.org_id = ?
       ORDER BY er.started_at DESC, er.rowid DESC`,
    ).all(suiteId, organizationId).map((row) => toListedRun(row as ListedRunRow));
  }

  /**
   * The case results of the organization's run `runId` in order, each with the dataset case it
   * scored as that case reads now; empty for another organization's run. Callers decide who may
   * read a sealed dataset's results.
   */
  findResultsWithCasesByRunIdInOrg(runId: string, organizationId: string): EvalResultWithCase[] {
    return this.db.prepare(
      `SELECT res.*, dc.inputs AS case_inputs, dc.expected AS case_expected, dc.description AS case_description
       FROM eval_results res
       JOIN eval_runs er ON er.id = res.run_id
       ${ORG_SCOPE}
       LEFT JOIN dataset_cases dc ON dc.id = res.case_id
       WHERE res.run_id = ? AND w.org_id = ? ORDER BY res.seq`,
    ).all(runId, organizationId).map((raw) => {
      const { case_inputs: inputs, case_expected: expected, case_description: description, ...row } = raw as Record<string, unknown> & ResultCaseColumns;
      return {
        ...toResult(row),
        case: inputs === null || expected === null ? null : { inputs, expected, description: description ?? '' },
      };
    });
  }

  findResultsByRunId(runId: string): EvalResult[] {
    return this.db.prepare('SELECT * FROM eval_results WHERE run_id = ? ORDER BY seq')
      .all(runId).map((row) => toResult(row as Record<string, unknown>));
  }

  /**
   * Records a run as running; it is `external` unless the caller executed the
   * release's own manifest. A release run is started at once, so its
   * heartbeat starts fresh; an external run waits for {@link claimRun}.
   */
  createRun(data: { releaseId: string; datasetId: string; scorer: string; source?: EvalRunSource; startedBy?: string | null }, organizationId?: string): EvalRun | null {
    if (organizationId && !this.releaseAndDatasetInOrg(data.releaseId, data.datasetId, organizationId)) return null;
    const source = data.source ?? 'external';
    return this.insertRun(crypto.randomUUID(), {
      releaseId: data.releaseId, datasetId: data.datasetId, scorer: data.scorer, source, startedBy: data.startedBy ?? null, working: source !== 'external',
    });
  }

  /** Whether the release and the dataset both belong to the organization. */
  private releaseAndDatasetInOrg(releaseId: string, datasetId: string, organizationId: string): boolean {
    return this.db.prepare(
      `SELECT 1 FROM releases r
       JOIN capabilities rc ON rc.id = r.capability_id
       JOIN projects rp ON rp.id = rc.project_id
       JOIN workspaces rw ON rw.id = rp.workspace_id
       JOIN datasets d ON d.id = ?
       JOIN capabilities dc ON dc.id = d.capability_id
       JOIN projects dp ON dp.id = dc.project_id
       JOIN workspaces dw ON dw.id = dp.workspace_id
       WHERE r.id = ? AND rw.org_id = ? AND dw.org_id = ?`,
    ).get(datasetId, releaseId, organizationId, organizationId) !== undefined;
  }

  private insertRun(id: string, record: RunRecord): EvalRun {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, source, scorer, score, passed, failed, total, status, started_at, finished_at,
        started_by, heartbeat_at, planned_case_ids, evaluation_id, resumed_from, suite_id, suite_version_id)
      VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, 'running', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id, record.releaseId, record.datasetId, record.source, record.scorer, record.total ?? 0, now, record.startedBy, record.working ? now : null,
        record.plannedCaseIds ? JSON.stringify(record.plannedCaseIds) : null, record.evaluationId ?? null, record.resumedFrom ?? null,
        record.suiteId ?? null, record.suiteVersionId ?? null,
      );
    const run = this.findRunById(id);
    if (!run) throw new Error(`eval run ${id} was not recorded`);
    return run;
  }

  /**
   * Records one release-sourced run per dataset of a release evaluation, all
   * running, as one evaluation, unless the release already has a release
   * run whose server is still beating (newer than `staleBefore`): then
   * nothing is recorded and null is returned. `plannedCaseIds` names, per
   * dataset, the cases its run scores, so an interrupted run can continue.
   * `freshStartReason`, recorded on every run, says why the evaluation
   * started afresh instead of continuing the release's interrupted one.
   * The check and the inserts are one immediate transaction, so two servers
   * cannot both start evaluating a release.
   */
  startReleaseRuns(
    data: {
      releaseId: string;
      datasetIds: readonly string[];
      scorer: string;
      startedBy: string | null;
      staleBefore: string;
      plannedCaseIds?: Readonly<Record<string, readonly string[]>>;
      freshStartReason?: string;
    },
    organizationId: string,
  ): EvalRun[] | null {
    return this.db.transaction((): EvalRun[] | null => {
      if (this.releaseBusy(data.releaseId, data.staleBefore)) return null;
      const evaluationId = crypto.randomUUID();
      const runs: EvalRun[] = [];
      for (const datasetId of data.datasetIds) {
        const created = this.createRun({ releaseId: data.releaseId, datasetId, scorer: data.scorer, source: 'release', startedBy: data.startedBy }, organizationId);
        if (!created) throw new Error(`release ${data.releaseId} or dataset ${datasetId} is not in organization ${organizationId}`);
        const planned = data.plannedCaseIds?.[datasetId];
        this.db.prepare('UPDATE eval_runs SET evaluation_id = ?, planned_case_ids = ?, fresh_start_reason = ? WHERE id = ?')
          .run(evaluationId, planned ? JSON.stringify(planned) : null, data.freshStartReason ?? null, created.id);
        runs.push(data.freshStartReason === undefined ? created : { ...created, freshStartReason: data.freshStartReason });
      }
      return runs;
    }).immediate();
  }

  /**
   * Records one suite-sourced run per dataset of a suite's dataset run, all
   * running and planning their cases (`plannedCaseIds`), as one evaluation of
   * release `releaseId` graded by suite version `suiteVersionId`, unless the
   * suite already has a suite run whose server is still beating (newer than
   * `staleBefore`): then nothing is recorded and null is returned. One
   * immediate transaction, so two servers cannot both run a suite at once.
   *
   * @throws Error when the release or a dataset is not the organization's.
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
  ): EvalRun[] | null {
    return this.db.transaction((): EvalRun[] | null => {
      const busy = this.db.prepare(`SELECT 1 FROM eval_runs
        WHERE suite_id = ? AND source = 'suite' AND status = 'running' AND heartbeat_at IS NOT NULL AND heartbeat_at >= ? LIMIT 1`)
        .get(data.suiteId, data.staleBefore) !== undefined;
      if (busy) return null;
      const evaluationId = crypto.randomUUID();
      return data.datasetIds.map((datasetId) => {
        if (!this.releaseAndDatasetInOrg(data.releaseId, datasetId, organizationId)) {
          throw new Error(`release ${data.releaseId} or dataset ${datasetId} is not in organization ${organizationId}`);
        }
        const planned = data.plannedCaseIds[datasetId] ?? [];
        return this.insertRun(crypto.randomUUID(), {
          releaseId: data.releaseId, datasetId, scorer: data.scorer, source: 'suite', startedBy: data.startedBy, working: true,
          total: planned.length, plannedCaseIds: planned, evaluationId, suiteId: data.suiteId, suiteVersionId: data.suiteVersionId,
        });
      });
    }).immediate();
  }

  /** The running runs of the organization's suite: the datasets of its run still in progress. */
  runningSuiteRunIdsInOrg(suiteId: string, organizationId: string): string[] {
    return (this.db.prepare(`SELECT er.id AS id FROM eval_runs er ${ORG_SCOPE}
       WHERE er.suite_id = ? AND w.org_id = ? AND er.source = 'suite' AND er.status = 'running'`)
      .all(suiteId, organizationId) as Array<{ id: string }>).map((row) => row.id);
  }

  /**
   * The runs of the release's most recent evaluation, without the
   * interrupted runs a continuation took over (the continuation stands in
   * for each). Empty when the release's newest release run belongs to no
   * recorded evaluation (it started before evaluations were recorded), or
   * the organization has no such release.
   */
  latestReleaseEvaluationInOrg(releaseId: string, organizationId: string): EvalRun[] {
    const newest = this.db.prepare(`SELECT er.evaluation_id AS evaluation_id FROM eval_runs er ${ORG_SCOPE}
       WHERE er.release_id = ? AND w.org_id = ? AND er.source = 'release'
       ORDER BY er.started_at DESC, er.rowid DESC LIMIT 1`).get(releaseId, organizationId) as { evaluation_id: string | null } | undefined;
    if (!newest?.evaluation_id) return [];
    return this.db.prepare(`SELECT * FROM eval_runs WHERE evaluation_id = ? AND release_id = ? AND resumed_as IS NULL ORDER BY started_at, rowid`)
      .all(newest.evaluation_id, releaseId).map((row) => toRun(row as RunRow));
  }

  /** The dataset cases the run scores, in order; null when it did not record them (it started before they were). */
  plannedCaseIds(id: string): string[] | null {
    const row = this.db.prepare('SELECT planned_case_ids FROM eval_runs WHERE id = ?').get(id) as { planned_case_ids: string | null } | undefined;
    if (!row?.planned_case_ids) return null;
    return PlannedCaseIdsSchema.parse(JSON.parse(row.planned_case_ids));
  }

  /**
   * Continues the organization's interrupted external run as a new running
   * run `continuationId`, started by `startedBy`, with the results it
   * recorded copied and its heartbeat fresh. Null when the organization has
   * no such external run, or it is not interrupted, was already continued
   * (so a run is continued at most once) or its results were deleted by
   * retention.
   */
  resumeExternalRun(id: string, continuationId: string, startedBy: string | null, organizationId: string): EvalRun | null {
    return this.db.transaction((): EvalRun | null => {
      const run = this.findRunByIdInOrg(id, organizationId);
      if (!run || run.source !== 'external') return null;
      return this.continueRun(id, continuationId, startedBy);
    })();
  }

  /**
   * Continues the interrupted release runs `runIds` of the organization's
   * release as one evaluation (see {@link resumeExternalRun}), unless the
   * release has a release run whose server is still beating: then, or when
   * any of them is not an interrupted run of the release or was already
   * continued, nothing is recorded and null is returned. One immediate
   * transaction, so two servers cannot both continue it. `plannedCaseIds`
   * names, per interrupted run, the cases its continuation plans when they
   * differ from the run's own (the dataset changed since): the continuation
   * records them, and its total is their count.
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
  ): EvalRun[] | null {
    try {
      return this.db.transaction((): EvalRun[] | null => {
        if (this.releaseBusy(data.releaseId, data.staleBefore)) return null;
        return data.runIds.map((id) => {
          const run = this.findRunByIdInOrg(id, organizationId);
          const continued = run && run.source === 'release' && run.releaseId === data.releaseId
            ? this.continueRun(id, crypto.randomUUID(), data.startedBy, data.plannedCaseIds?.[id])
            : null;
          if (!continued) throw new ContinuationRefused();
          return continued;
        });
      }).immediate();
    } catch (error) {
      if (error instanceof ContinuationRefused) return null;
      throw error;
    }
  }

  /** Whether the release has a release run a server is still beating for (at or after `staleBefore`). */
  private releaseBusy(releaseId: string, staleBefore: string): boolean {
    return this.db.prepare(`SELECT 1 FROM eval_runs
      WHERE release_id = ? AND source = 'release' AND status = 'running' AND heartbeat_at IS NOT NULL AND heartbeat_at >= ? LIMIT 1`)
      .get(releaseId, staleBefore) !== undefined;
  }

  /**
   * Marks the interrupted run `id` as continued by `continuationId` and
   * records the continuation: running, worked on from now, with the run's
   * evaluation and results, and its plan (or `plannedCaseIds`, with as many
   * cases in total, when given). Null when `id` is not interrupted, was
   * already continued, or its results were deleted by retention (what it
   * scored is no longer known). Call inside a transaction.
   */
  private continueRun(id: string, continuationId: string, startedBy: string | null, plannedCaseIds?: readonly string[]): EvalRun | null {
    const claimed = this.db.prepare(`UPDATE eval_runs SET resumed_as = ?
      WHERE id = ? AND status = 'interrupted' AND resumed_as IS NULL AND results_purged_at IS NULL`)
      .run(continuationId, id).changes > 0;
    if (!claimed) return null;
    const row = this.db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(id) as RunRow;
    const continuation = this.insertRun(continuationId, {
      releaseId: row.release_id, datasetId: row.dataset_id, scorer: row.scorer, source: sourceOf(row.source),
      startedBy, working: true, total: plannedCaseIds ? plannedCaseIds.length : row.total, plannedCaseIds: plannedCaseIds ?? this.plannedCaseIds(id),
      evaluationId: row.evaluation_id, resumedFrom: id,
    });
    const copy = this.db.prepare(`INSERT INTO eval_results (id, run_id, case_id, seq, passed, actual, error, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const result of this.findResultsByRunId(id)) {
      copy.run(crypto.randomUUID(), continuationId, result.caseId, result.seq, result.passed ? 1 : 0, result.actual, result.error, result.latencyMs);
    }
    return continuation;
  }

  /**
   * Starts an external run created by `POST /api/eval-runs`: it becomes
   * `startedBy`'s, with `total` cases and a fresh heartbeat, and records the
   * cases it plans to score (`plannedCaseIds`), so it can be continued once
   * interrupted. Null when the run was already started or has ended, so no
   * run is scored twice.
   */
  claimRun(id: string, startedBy: string, total: number, plannedCaseIds?: readonly string[]): EvalRun | null {
    const claimed = this.db.prepare(`UPDATE eval_runs SET started_by = ?, heartbeat_at = ?, total = ?, planned_case_ids = ?
      WHERE id = ? AND status = 'running' AND heartbeat_at IS NULL`)
      .run(startedBy, new Date().toISOString(), total, plannedCaseIds ? JSON.stringify(plannedCaseIds) : null, id).changes > 0;
    return claimed ? this.findRunById(id) : null;
  }

  /**
   * Records a running run's score and end status. A run that already ended
   * (cancelled, or interrupted) keeps its end, and null is returned.
   */
  updateRun(id: string, data: Partial<Pick<EvalRun, 'score' | 'passed' | 'failed' | 'total' | 'status'>>): EvalRun | null {
    const existing = this.findRunById(id);
    if (!existing || existing.status !== 'running') return null;
    const merged = { ...existing, ...data, finishedAt: new Date().toISOString() };
    const changed = this.db.prepare(`UPDATE eval_runs SET score = ?, passed = ?, failed = ?, total = ?, status = ?, finished_at = ? WHERE id = ? AND status = 'running'`)
      .run(merged.score, merged.passed, merged.failed, merged.total, merged.status, merged.finishedAt, id).changes > 0;
    return changed ? merged : null;
  }

  /** Ends running runs among `ids` as `status`, recording why; returns the ids it ended. */
  endRuns(ids: readonly string[], status: UnmeasuredEnd, error: string): string[] {
    const end = this.db.prepare(`UPDATE eval_runs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'`);
    const finishedAt = new Date().toISOString();
    return this.db.transaction(() => ids.filter((id) => end.run(status, error.slice(0, 2000), finishedAt, id).changes > 0))();
  }

  /** Refreshes the heartbeat of the running runs among `ids`; false when none of them still runs. */
  heartbeatRuns(ids: readonly string[], at = new Date().toISOString()): boolean {
    const beat = this.db.prepare(`UPDATE eval_runs SET heartbeat_at = ? WHERE id = ? AND status = 'running'`);
    return this.db.transaction(() => ids.reduce((alive, id) => beat.run(at, id).changes > 0 || alive, false))();
  }

  /** Whether any of the runs among `ids` still runs; a read, cheap enough to check every second. */
  anyRunRunning(ids: readonly string[]): boolean {
    const running = this.db.prepare(`SELECT 1 FROM eval_runs WHERE id = ? AND status = 'running'`);
    return ids.some((id) => running.get(id) !== undefined);
  }

  /**
   * The running release-sourced runs of a release: the datasets of its
   * evaluation still in progress.
   */
  runningReleaseRunIdsInOrg(releaseId: string, organizationId: string): string[] {
    return (this.db.prepare(`SELECT er.id AS id FROM eval_runs er ${ORG_SCOPE}
       WHERE er.release_id = ? AND w.org_id = ? AND er.source = 'release' AND er.status = 'running'`)
      .all(releaseId, organizationId) as Array<{ id: string }>).map((row) => row.id);
  }

  /** Ends as interrupted every started run whose heartbeat is older than `staleBefore`; returns how many. */
  failInterrupted(staleBefore: string, error: string): number {
    return this.db.prepare(`UPDATE eval_runs SET status = 'interrupted', error = ?, finished_at = ?
      WHERE status = 'running' AND heartbeat_at IS NOT NULL AND heartbeat_at < ?`).run(error, new Date().toISOString(), staleBefore).changes;
  }

  /** Records one case's result of a run. */
  addResult(data: { runId: string; caseId: string | null; seq: number; passed: boolean; actual: string; error: string; latencyMs: number }): EvalResult {
    const id = crypto.randomUUID();
    this.db.prepare(`INSERT INTO eval_results (id, run_id, case_id, seq, passed, actual, error, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, data.runId, data.caseId, data.seq, data.passed ? 1 : 0, data.actual, data.error, data.latencyMs);
    return {
      id, runId: data.runId, caseId: data.caseId, seq: data.seq,
      passed: data.passed, actual: data.actual, error: data.error, latencyMs: data.latencyMs,
    };
  }
}
