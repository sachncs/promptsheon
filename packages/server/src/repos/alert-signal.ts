import type Database from 'better-sqlite3';
import { z } from 'zod';

const RunOutcomesRowSchema = z.object({ total: z.number().int(), errors: z.number().int().nullable() });
const CountRowSchema = z.object({ count: z.number().int() });
const DurationRowSchema = z.object({ ms: z.number() });
const SpendRowSchema = z.object({ total: z.number() });
const OldestRowSchema = z.object({ oldest: z.string().nullable() });
const ReleaseRowSchema = z.object({ id: z.string(), status: z.enum(['canary', 'active', 'review']), since: z.string() });

/** Finished runs in a window and how many of them ended in error. */
export interface RunOutcomes {
  total: number;
  errors: number;
}

/** A release in the given status, and since when, as stored. */
export interface ReleaseInStatus {
  id: string;
  status: 'canary' | 'active' | 'review';
  since: string;
}

/** The evidence events an alert rule can count. */
export type CountedEvidence = 'watchdog.tripped' | 'context.lost';

/** Joins a release to the organization that owns it. */
const RELEASE_ORGANIZATION_JOIN = `
  JOIN capabilities c ON c.id = r.capability_id
  JOIN projects p ON p.id = c.project_id
  JOIN workspaces w ON w.id = p.workspace_id`;

/**
 * Read-only measures alert rules are judged on, each scoped to one
 * organization and computed over rows since a cut-off. Timestamps are
 * compared with `julianday` because rows store ISO-8601 and SQLite
 * `CURRENT_TIMESTAMP` forms side by side.
 */
export class AlertSignalRepo {
  private readonly runOutcomesStatement: Database.Statement;
  private readonly durationCountStatement: Database.Statement;
  private readonly durationAtRankStatement: Database.Statement;
  private readonly spendStatement: Database.Statement;
  private readonly evidenceCountStatement: Database.Statement;
  private readonly evidenceRunCountStatement: Database.Statement;
  private readonly releasesStatement: Database.Statement;
  private readonly oldestDueJobStatement: Database.Statement;

  constructor(db: Database.Database) {
    const finishedRuns = `FROM trace_runs
      WHERE organization_id = ? AND end_time IS NOT NULL AND status IN ('success', 'error')
        AND julianday(end_time) >= julianday(?)`;
    this.runOutcomesStatement = db.prepare(`SELECT COUNT(*) AS total, SUM(status = 'error') AS errors ${finishedRuns}`);
    this.durationCountStatement = db.prepare(`SELECT COUNT(*) AS count ${finishedRuns}`);
    this.durationAtRankStatement = db.prepare(
      // julianday arithmetic carries float error; durations are whole milliseconds.
      `SELECT ROUND((julianday(end_time) - julianday(start_time)) * 86400000.0) AS ms ${finishedRuns} ORDER BY ms LIMIT 1 OFFSET ?`,
    );
    this.spendStatement = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger WHERE org_id = ? AND recorded_at >= ?');
    this.evidenceCountStatement = db.prepare(
      'SELECT COUNT(*) AS count FROM evidence_records WHERE organization_id = ? AND event_type = ? AND julianday(occurred_at) >= julianday(?)',
    );
    this.evidenceRunCountStatement = db.prepare(
      'SELECT COUNT(DISTINCT correlation_id) AS count FROM evidence_records WHERE organization_id = ? AND event_type = ? AND julianday(occurred_at) >= julianday(?)',
    );
    this.oldestDueJobStatement = db.prepare(
      "SELECT MIN(available_at) AS oldest FROM execution_jobs WHERE organization_id = ? AND state = 'queued' AND julianday(available_at) <= julianday(?)",
    );
    this.releasesStatement = db.prepare(
      `SELECT r.id, r.status,
         COALESCE((SELECT MAX(t.created_at) FROM release_transitions t WHERE t.release_id = r.id AND t.to_status = r.status), r.updated_at) AS since
       FROM releases r ${RELEASE_ORGANIZATION_JOIN}
       WHERE w.org_id = ? AND r.status = ?
       ORDER BY r.created_at, r.id`,
    );
  }

  /** Runs that finished since `since` and how many ended in error. */
  runOutcomes(organizationId: string, since: string): RunOutcomes {
    const row = RunOutcomesRowSchema.parse(this.runOutcomesStatement.get(organizationId, since));
    return { total: row.total, errors: row.errors ?? 0 };
  }

  /**
   * Nearest-rank `percentile` (0–1] of the durations, in milliseconds, of runs
   * that finished since `since`; null when none did.
   */
  runDurationPercentileMs(organizationId: string, since: string, percentile: number): number | null {
    if (!(percentile > 0 && percentile <= 1)) throw new RangeError(`percentile must be in (0, 1], got ${percentile}`);
    const { count } = CountRowSchema.parse(this.durationCountStatement.get(organizationId, since));
    if (count === 0) return null;
    const rank = Math.ceil(percentile * count);
    return DurationRowSchema.parse(this.durationAtRankStatement.get(organizationId, since, rank - 1)).ms;
  }

  /** Model spend booked since `sinceMs` (epoch milliseconds), in USD. The ledger keeps seven days. */
  spendUsd(organizationId: string, sinceMs: number): number {
    return SpendRowSchema.parse(this.spendStatement.get(organizationId, sinceMs)).total;
  }

  /** Evidence events of `eventType` recorded since `since`. */
  evidenceCount(organizationId: string, eventType: CountedEvidence, since: string): number {
    return CountRowSchema.parse(this.evidenceCountStatement.get(organizationId, eventType, since)).count;
  }

  /** Distinct runs that recorded an event of `eventType` since `since`. */
  runsWithEvidence(organizationId: string, eventType: CountedEvidence, since: string): number {
    return CountRowSchema.parse(this.evidenceRunCountStatement.get(organizationId, eventType, since)).count;
  }

  /**
   * When the oldest queued job that was due to start by `now` became due; null
   * when none is waiting. A job held back for a retry backoff is not yet due.
   */
  oldestDueQueuedJob(organizationId: string, now: string): string | null {
    return OldestRowSchema.parse(this.oldestDueJobStatement.get(organizationId, now)).oldest;
  }

  /** The organization's releases now in `status`, each with when it entered that status. */
  releasesIn(organizationId: string, status: ReleaseInStatus['status']): ReleaseInStatus[] {
    return this.releasesStatement.all(organizationId, status).map((row) => ReleaseRowSchema.parse(row));
  }
}
