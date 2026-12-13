import type Database from 'better-sqlite3';
import type { AutonomyGovernor } from '../application/autonomy-governor.js';
import type { EvidenceRepo } from '../repos/evidence.js';
import { SQL_NOW } from '../repos/sql-time.js';

const DEFAULT_RETENTION_DAYS = 90;
/** Who a scheduled sweep's decision records name. */
export const RETENTION_SWEEPER_ACTOR = 'retention-sweeper';
/** Action of the decision a scheduled sweep records for each organization it deleted rows of. */
export const RETENTION_SWEPT_ACTION = 'retention.swept';

/** Scopes `er` (eval_runs) to its organization, as `w`, through its release. */
const EVAL_RUN_ORG_SCOPE = `JOIN releases r ON r.id = er.release_id
  JOIN capabilities c ON c.id = r.capability_id
  JOIN projects p ON p.id = c.project_id
  JOIN workspaces w ON w.id = p.workspace_id`;

/** Scopes `sr` (eval_suite_runs) to its organization, as `w`, through its suite. */
const SUITE_RUN_ORG_SCOPE = `JOIN eval_suites es ON es.id = sr.suite_id
  JOIN capabilities c ON c.id = es.capability_id
  JOIN projects p ON p.id = c.project_id
  JOIN workspaces w ON w.id = p.workspace_id`;

/**
 * Which runs (`er` or `sr`) the sweep may clear the results of: those started
 * before the cutoff (bound first) in the organization (bound second) that are
 * not running. A run keeps the `started_at` it began with when resumed, and a
 * long run outlives its start, so the horizon alone would delete what a
 * running run scored or is reading and mark it purged mid-run. A running run
 * is cleared at the first sweep after it ends (an abandoned one is ended
 * interrupted by the stale-run reconciler first).
 */
const sweepableRun = (alias: 'er' | 'sr') => `${alias}.started_at < ? AND w.org_id = ? AND ${alias}.status <> 'running'`;

interface SweepResult {
  table: string;
  deletedRows: number;
  cutoff: string;
}

interface AuditAppender {
  append(entry: {
    userId: string;
    action: string;
    resource: string;
    details: string;
    resourceKind: string;
    resourceId: string;
    /** The organization the action was taken in; omitted, the actor's home organization is used. */
    organizationId?: string;
  }): void;
}

/**
 * RetentionSweeper — platform-level cron that prunes rows
 * older than the configured retention window.
 *
 * The audit chain itself is hash-linked and append-only, so
 * audit_entries are NOT pruned. Eval run case results, suite run
 * graded trials and the trials callers supplied to suite runs, and
 * human-review decided entries are cleared per workspace at the
 * configured horizon; the workspace boundary is the closest scoped
 * identifier the eval tables carry. A run still running keeps its
 * results until it ends, whenever it started. The runs themselves are kept,
 * each marked with when its results went (`results_purged_at`), so
 * an interrupted run is never resumed as if it had scored nothing.
 *
 * Per-org retention overrides live in the system_config table
 * (`org.retention.days.<orgId>`). Falling back to the
 * DEFAULT_RETENTION_DAYS keeps the sweep safe for orgs that
 * haven't pinned a value.
 *
 * A scheduled sweep deletes with no person in the loop, so the
 * rows it deletes for each organization are recorded as one
 * settled platform decision, in the same transaction as the
 * deletions: if the record cannot be written, nothing is deleted.
 * Retention is the organization's own policy, so the autonomy
 * level and caps never refuse it.
 */
export class RetentionSweeper {
  private interval: ReturnType<typeof setInterval> | null = null;

  constructor(
    private db: Database.Database,
    /** Records each sweep; must write to `db` so an entry and its deletions commit together. */
    private appendAudit: AuditAppender,
    private clock: () => Date = () => new Date(),
    private readonly evidence?: EvidenceRepo,
    /** Told when a scheduled sweep fails; the next period tries again. */
    private readonly logger?: { error(data: Record<string, unknown>, message: string): void },
    /** Records what scheduled sweeps delete; must write to `db` so a record and its deletions commit together. */
    private readonly decisions?: Pick<AutonomyGovernor, 'recordScheduled'>,
  ) {}

  /** Sweeps now and then every `periodMs` until {@link stop}. A failed sweep never throws out of the timer. */
  start(periodMs = 6 * 60 * 60 * 1000): void {
    this.sweepAndLogFailure();
    this.interval = setInterval(() => this.sweepAndLogFailure(), periodMs);
  }

  /**
   * A sweep can fail for reasons that pass (a database lock held past the
   * busy timeout, a full disk). Thrown from a timer, the error would end the
   * process, so a scheduled sweep logs it and waits for the next period.
   */
  private sweepAndLogFailure(): void {
    try {
      this.sweepScheduled();
    } catch (error) {
      this.logger?.error({ err: error }, 'retention sweep failed; retrying at the next period');
    }
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  retentionDaysFor(orgId: string): number {
    const row = this.db
      .prepare("SELECT value FROM system_config WHERE key = ?")
      .get(`org.retention.days.${orgId}`) as { value: string } | undefined;
    if (!row) return DEFAULT_RETENTION_DAYS;
    const n = Number.parseInt(row.value, 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_RETENTION_DAYS;
  }

  setRetentionDaysFor(orgId: string, days: number): void {
    this.db
      .prepare(
        `INSERT INTO system_config (key, value, updated_by, updated_at) VALUES (?, ?, 'system', ${SQL_NOW})
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = ${SQL_NOW}, write_ts = write_ts + 1`,
      )
      .run(`org.retention.days.${orgId}`, String(days));
  }

  /**
   * Sweeps one organization (or every one) on a person's request. The audit
   * entry names `requestedBy`, the person who asked, so a deletion someone
   * started is never filed as the platform's own. Records no decision.
   */
  sweepOnce(orgId?: string, retentionClass?: string, requestedBy = 'system'): SweepResult[] {
    return this.sweep(orgId, retentionClass, false, requestedBy);
  }

  /**
   * The sweep {@link start} runs each period: every organization, each one's
   * deletions recorded as a settled platform decision when it has any.
   */
  sweepScheduled(): SweepResult[] {
    return this.sweep(undefined, undefined, true, 'system');
  }

  private sweep(orgId: string | undefined, retentionClass: string | undefined, recordDecisions: boolean, actorId: string): SweepResult[] {
    const out: SweepResult[] = [];
    const organizations = orgId ? [orgId] : this.organizationIds();
    this.db.transaction(() => {
      for (const currentOrgId of organizations) {
        const swept: SweepResult[] = [];
        const retentionDays = this.retentionDaysFor(currentOrgId);
        const cutoff = new Date(this.clock().getTime() - retentionDays * 86_400_000).toISOString();
        const now = this.clock().toISOString();
        // A run keeps when its results went, so an interrupted one is never resumed as if it had scored nothing.
        this.db
          .prepare(
            `UPDATE eval_runs SET results_purged_at = ?
             WHERE results_purged_at IS NULL
               AND EXISTS (SELECT 1 FROM eval_results res WHERE res.run_id = eval_runs.id)
               AND EXISTS (SELECT 1 FROM eval_runs er ${EVAL_RUN_ORG_SCOPE} WHERE er.id = eval_runs.id AND ${sweepableRun('er')})`,
          )
          .run(now, cutoff, currentOrgId);
        const evalResults = this.db
          .prepare(
            `DELETE FROM eval_results
             WHERE EXISTS (SELECT 1 FROM eval_runs er ${EVAL_RUN_ORG_SCOPE} WHERE er.id = eval_results.run_id AND ${sweepableRun('er')})`,
          )
          .run(cutoff, currentOrgId);
        if (evalResults.changes > 0) {
          swept.push({ table: 'eval_results', deletedRows: evalResults.changes, cutoff });
        }

        this.db
          .prepare(
            `UPDATE eval_suite_runs SET results_purged_at = ?
             WHERE results_purged_at IS NULL
               AND EXISTS (SELECT 1 FROM eval_suite_trial_results t WHERE t.run_id = eval_suite_runs.id)
               AND EXISTS (SELECT 1 FROM eval_suite_runs sr ${SUITE_RUN_ORG_SCOPE} WHERE sr.id = eval_suite_runs.id AND ${sweepableRun('sr')})`,
          )
          .run(now, cutoff, currentOrgId);
        const trialResults = this.db
          .prepare(
            `DELETE FROM eval_suite_trial_results
             WHERE EXISTS (SELECT 1 FROM eval_suite_runs sr ${SUITE_RUN_ORG_SCOPE} WHERE sr.id = eval_suite_trial_results.run_id AND ${sweepableRun('sr')})`,
          )
          .run(cutoff, currentOrgId);
        if (trialResults.changes > 0) {
          swept.push({ table: 'eval_suite_trial_results', deletedRows: trialResults.changes, cutoff });
        }

        const suppliedTrials = this.db
          .prepare(
            `DELETE FROM eval_suite_run_supplied_trials
             WHERE EXISTS (SELECT 1 FROM eval_suite_runs sr ${SUITE_RUN_ORG_SCOPE} WHERE sr.id = eval_suite_run_supplied_trials.run_id AND ${sweepableRun('sr')})`,
          )
          .run(cutoff, currentOrgId);
        if (suppliedTrials.changes > 0) {
          swept.push({ table: 'eval_suite_run_supplied_trials', deletedRows: suppliedTrials.changes, cutoff });
        }

        const reviews = this.db
          .prepare(
            `DELETE FROM human_review_queue
             WHERE submitted_at < ?
               AND EXISTS (
                 SELECT 1
                 FROM eval_suites es
                 JOIN capabilities c ON c.id = es.capability_id
                 JOIN projects p ON p.id = c.project_id
                 JOIN workspaces w ON w.id = p.workspace_id
                 WHERE es.id = human_review_queue.suite_id AND w.org_id = ?
               )`,
          )
          .run(cutoff, currentOrgId);
        if (reviews.changes > 0) {
          swept.push({ table: 'human_review_queue', deletedRows: reviews.changes, cutoff });
        }

        const evidenceRows = this.evidence?.deleteBefore(currentOrgId, cutoff, retentionClass);
        if (evidenceRows && evidenceRows > 0) {
          swept.push({ table: 'evidence_records', deletedRows: evidenceRows, cutoff });
        }
        if (recordDecisions && swept.length > 0) this.recordSweep(currentOrgId, retentionDays, cutoff, swept);
        out.push(...swept);
      }
      // The deletions and their audit entry commit together, so a refused entry deleted nothing.
      if (out.length > 0) {
        this.appendAudit.append({
          userId: actorId,
          action: 'org.retention.swept',
          resource: 'platform',
          details: JSON.stringify({ organizationId: orgId ?? null, swept: out }),
          resourceKind: 'platform',
          resourceId: 'retention-sweeper',
          ...(orgId === undefined ? {} : { organizationId: orgId }),
        });
      }
    })();
    return out;
  }

  /** The deletions have run in the open transaction, so the decision carries its outcome from the start. */
  private recordSweep(organizationId: string, retentionDays: number, cutoff: string, swept: SweepResult[]): void {
    this.decisions?.recordScheduled(organizationId, {
      actorId: RETENTION_SWEEPER_ACTOR,
      action: RETENTION_SWEPT_ACTION,
      subjectKind: 'organization',
      subjectId: organizationId,
      reason: `rows older than the organization's retention of ${retentionDays} days`,
      evidence: {
        retentionDays,
        cutoff,
        outcome: { status: 'deleted', swept: swept.map(({ table, deletedRows }) => ({ table, deletedRows })) },
      },
    });
  }

  private organizationIds(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT org_id FROM workspaces WHERE org_id IS NOT NULL')
      .all() as Array<{ org_id: string }>;
    return rows.map((row) => row.org_id);
  }
}
