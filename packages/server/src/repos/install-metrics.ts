import type Database from 'better-sqlite3';
import { z } from 'zod';

const StateCountRowSchema = z.object({ state: z.string(), count: z.number().int() });
const SeverityCountRowSchema = z.object({ severity: z.string(), count: z.number().int() });
const OldestRowSchema = z.object({ oldest: z.string().nullable() });

/**
 * Install-wide operational counts for the metrics endpoint. Every figure is a
 * total across all organizations; no query returns an organization's id,
 * name or any per-tenant breakdown.
 */
export class InstallMetricsRepo {
  private readonly jobsByStateStatement: Database.Statement;
  private readonly oldestDueJobStatement: Database.Statement;
  private readonly activeAlertsStatement: Database.Statement;

  constructor(db: Database.Database) {
    this.jobsByStateStatement = db.prepare('SELECT state, COUNT(*) AS count FROM execution_jobs GROUP BY state ORDER BY state');
    this.oldestDueJobStatement = db.prepare(
      "SELECT MIN(available_at) AS oldest FROM execution_jobs WHERE state = 'queued' AND julianday(available_at) <= julianday(?)",
    );
    this.activeAlertsStatement = db.prepare(
      "SELECT severity, COUNT(*) AS count FROM alerts WHERE status = 'active' GROUP BY severity ORDER BY severity",
    );
  }

  /** Execution jobs in each state. */
  jobsByState(): Array<{ state: string; count: number }> {
    return this.jobsByStateStatement.all().map((row) => StateCountRowSchema.parse(row));
  }

  /** When the oldest queued job due by `now` became due; null when none is waiting. */
  oldestDueQueuedJob(now: string): string | null {
    return OldestRowSchema.parse(this.oldestDueJobStatement.get(now)).oldest;
  }

  /** Active alerts of each severity. */
  activeAlertsBySeverity(): Array<{ severity: string; count: number }> {
    return this.activeAlertsStatement.all().map((row) => SeverityCountRowSchema.parse(row));
  }
}
