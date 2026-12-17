import type Database from 'better-sqlite3';
import { z } from 'zod';

const CountRowSchema = z.object({ count: z.number().int().nonnegative() });

/**
 * Counts an organization's working evaluation runs across suite runs and
 * eval runs, for the cap every server sharing the database enforces (see
 * `BackgroundEvalRuns`). A run counts while it is running with a fresh
 * heartbeat; a release evaluation, or a suite's dataset run, counts once for
 * all its datasets' rows, and an external run not yet started (no heartbeat)
 * does not count.
 */
export class EvalRunCapacityRepo {
  constructor(private readonly db: Database.Database) {}

  /** Working runs of the organization whose heartbeat is at or after `staleBefore`. */
  countRunningInOrg(organizationId: string, staleBefore: string): number {
    const row = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM eval_suite_runs r
           JOIN eval_suites s ON s.id = r.suite_id
           JOIN capabilities c ON c.id = s.capability_id
           JOIN projects p ON p.id = c.project_id
           JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? AND r.status = 'running' AND r.heartbeat_at >= ?)
      + (SELECT COUNT(DISTINCT CASE
                                 WHEN er.source = 'release' THEN 'release:' || er.release_id
                                 WHEN er.source = 'suite' AND er.evaluation_id IS NOT NULL THEN 'suite:' || er.evaluation_id
                                 ELSE er.id END)
           FROM eval_runs er
           JOIN releases rel ON rel.id = er.release_id
           JOIN capabilities c ON c.id = rel.capability_id
           JOIN projects p ON p.id = c.project_id
           JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? AND er.status = 'running' AND er.heartbeat_at >= ?) AS count
    `).get(organizationId, staleBefore, organizationId, staleBefore);
    return CountRowSchema.parse(row).count;
  }

  /**
   * Runs `work` in an immediate transaction: it takes the database's write
   * lock first, so another server's count-then-claim waits for this one.
   * Nested inside another transaction, it becomes a savepoint of it.
   */
  atomically<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }
}
