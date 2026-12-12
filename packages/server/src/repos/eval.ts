import type { EvalRun, EvalRunSource, EvalRunStatus, EvalResult } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { camelize } from './base.js';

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
}

function toRun(row: RunRow): EvalRun {
  return {
    id: row.id,
    releaseId: row.release_id,
    datasetId: row.dataset_id,
    // Rows of unknown origin are treated as external, so they can never promote a release.
    source: row.source === 'release' ? 'release' : 'external',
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
  };
}

/** Ends a run that measured nothing: a person stopped it, or its server did. */
type UnmeasuredEnd = Extract<EvalRunStatus, 'cancelled' | 'interrupted'>;

/** Scopes `er` (eval_runs) to an organization through its release. */
const ORG_SCOPE = `JOIN releases r ON r.id = er.release_id
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id`;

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

  findMany(opts: { page: number; pageSize: number }): { items: EvalRun[]; total: number } {
    const total = (this.db.prepare('SELECT COUNT(*) as count FROM eval_runs').get() as { count: number }).count;
    const items = this.db.prepare('SELECT * FROM eval_runs ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(opts.pageSize, (opts.page - 1) * opts.pageSize).map((row) => toRun(row as RunRow));
    return { items, total };
  }

  findManyInOrg(organizationId: string, opts: { page: number; pageSize: number }): { items: EvalRun[]; total: number } {
    const scope = `FROM eval_runs er ${ORG_SCOPE} WHERE w.org_id = ?`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS count ${scope}`).get(organizationId) as { count: number }).count;
    const items = this.db.prepare(`SELECT er.* ${scope} ORDER BY er.started_at DESC LIMIT ? OFFSET ?`)
      .all(organizationId, opts.pageSize, (opts.page - 1) * opts.pageSize)
      .map((row) => toRun(row as RunRow));
    return { items, total };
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
    if (organizationId) {
      const valid = this.db.prepare(
        `SELECT 1 FROM releases r
         JOIN capabilities rc ON rc.id = r.capability_id
         JOIN projects rp ON rp.id = rc.project_id
         JOIN workspaces rw ON rw.id = rp.workspace_id
         JOIN datasets d ON d.id = ?
         JOIN capabilities dc ON dc.id = d.capability_id
         JOIN projects dp ON dp.id = dc.project_id
         JOIN workspaces dw ON dw.id = dp.workspace_id
         WHERE r.id = ? AND rw.org_id = ? AND dw.org_id = ?`,
      ).get(data.datasetId, data.releaseId, organizationId, organizationId);
      if (!valid) return null;
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const source = data.source ?? 'external';
    const startedBy = data.startedBy ?? null;
    this.db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, source, scorer, score, passed, failed, total, status, started_at, finished_at, started_by, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 'running', ?, NULL, ?, ?)`)
      .run(id, data.releaseId, data.datasetId, source, data.scorer, now, startedBy, source === 'release' ? now : null);
    return {
      id, releaseId: data.releaseId, datasetId: data.datasetId, source, scorer: data.scorer,
      score: 0, passed: 0, failed: 0, total: 0, status: 'running',
      startedAt: now, finishedAt: null, startedBy, error: null,
    };
  }

  /**
   * Records one release-sourced run per dataset of a release evaluation, all
   * running, unless the release already has a release run whose server is
   * still beating (newer than `staleBefore`): then nothing is recorded and
   * null is returned. The check and the inserts are one immediate
   * transaction, so two servers cannot both start evaluating a release.
   */
  startReleaseRuns(
    data: { releaseId: string; datasetIds: readonly string[]; scorer: string; startedBy: string | null; staleBefore: string },
    organizationId: string,
  ): EvalRun[] | null {
    return this.db.transaction((): EvalRun[] | null => {
      const busy = this.db.prepare(`SELECT 1 FROM eval_runs
        WHERE release_id = ? AND source = 'release' AND status = 'running' AND heartbeat_at IS NOT NULL AND heartbeat_at >= ? LIMIT 1`)
        .get(data.releaseId, data.staleBefore);
      if (busy) return null;
      const runs: EvalRun[] = [];
      for (const datasetId of data.datasetIds) {
        const run = this.createRun({ releaseId: data.releaseId, datasetId, scorer: data.scorer, source: 'release', startedBy: data.startedBy }, organizationId);
        if (!run) throw new Error(`release ${data.releaseId} or dataset ${datasetId} is not in organization ${organizationId}`);
        runs.push(run);
      }
      return runs;
    }).immediate();
  }

  /**
   * Starts an external run created by `POST /api/eval-runs`: it becomes
   * `startedBy`'s, with `total` cases and a fresh heartbeat. Null when the run
   * was already started or has ended, so no run is scored twice.
   */
  claimRun(id: string, startedBy: string, total: number): EvalRun | null {
    const claimed = this.db.prepare(`UPDATE eval_runs SET started_by = ?, heartbeat_at = ?, total = ?
      WHERE id = ? AND status = 'running' AND heartbeat_at IS NULL`).run(startedBy, new Date().toISOString(), total, id).changes > 0;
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
