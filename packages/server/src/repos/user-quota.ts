import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { DEFAULT_RUN_CAP_PERCENT, type UserQuota } from '@promptsheon/shared';

interface QuotaRow {
  id: string;
  organization_id: string;
  user_id: string;
  label: string;
  daily_runs: number | null;
  daily_tokens: number | null;
  daily_cost_micros: number | null;
  run_cap_percent: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function toQuota(row: QuotaRow): UserQuota {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    label: row.label,
    dailyRuns: row.daily_runs,
    dailyTokens: row.daily_tokens,
    dailyCostMicros: row.daily_cost_micros,
    runCapPercent: row.run_cap_percent,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Fields that define a user's daily quota of runs, tokens and cost (micro-dollars). */
export interface UserQuotaInput {
  organizationId: string;
  userId: string;
  label: string;
  dailyRuns?: number | null;
  dailyTokens?: number | null;
  dailyCostMicros?: number | null;
  /** Percent of each daily limit one job without its own ceiling may hold; {@link DEFAULT_RUN_CAP_PERCENT} when absent. */
  runCapPercent?: number;
  enabled?: boolean;
}

/** Runs, tokens and cost (micro-dollars) a user has consumed. */
export interface UserQuotaUsage {
  runs: number;
  tokens: number;
  costMicros: number;
}

/** Additional runs, tokens and cost (micro-dollars) a request would consume. */
export interface UserQuotaDelta {
  runs?: number;
  tokens?: number;
  costMicros?: number;
}

/** The first quota dimension a projected usage would exceed, with its limit and current use. */
export interface UserQuotaViolation {
  dimension: 'runs' | 'tokens' | 'costMicros';
  limit: number;
  used: number;
  message: string;
}

/**
 * Tokens and cost (micro-dollars) a job holds against its person's daily
 * quota while it is queued or running; null for a dimension the person's
 * policy does not limit.
 */
export interface UserQuotaReservation {
  tokens: number | null;
  costMicros: number | null;
}

/** What a person's queued and running jobs hold against today's quota, and how many jobs hold it. */
export interface UserQuotaHolds {
  jobs: number;
  tokens: number;
  costMicros: number;
}

/**
 * The most one job that declares no ceiling may hold of a daily `limit`:
 * `percent` of it, rounded down but never below one unit, so a small limit
 * still admits a run.
 */
export function perRunCap(limit: number, percent: number): number {
  return Math.max(1, Math.floor((limit * percent) / 100));
}

/** Raised when a quota reservation cannot be made or is invalid. */
export class UserQuotaReservationError extends Error {
  constructor(public readonly violation: UserQuotaViolation) {
    super(violation.message);
    this.name = 'UserQuotaReservationError';
  }
}

/** Persists and reads organization-scoped per-user quota policies. */
export class UserQuotaRepo {
  constructor(private readonly db: Database.Database) {}

  listForOrg(organizationId: string): UserQuota[] {
    const rows = this.db.prepare('SELECT * FROM user_quotas WHERE organization_id = ? ORDER BY updated_at DESC').all(organizationId) as QuotaRow[];
    return rows.map(toQuota);
  }

  findById(id: string): UserQuota | null {
    const row = this.db.prepare('SELECT * FROM user_quotas WHERE id = ?').get(id) as QuotaRow | undefined;
    return row ? toQuota(row) : null;
  }

  findForUser(organizationId: string, userId: string): UserQuota | null {
    const row = this.db.prepare('SELECT * FROM user_quotas WHERE organization_id = ? AND user_id = ?').get(organizationId, userId) as QuotaRow | undefined;
    return row ? toQuota(row) : null;
  }

  usage(organizationId: string, userId: string, now = new Date()): UserQuotaUsage {
    const dayStart = utcDayStart(now);
    const jobs = this.db.prepare(`SELECT COUNT(*) AS runs FROM execution_jobs WHERE organization_id = ? AND actor_id = ? AND created_at >= ?`).get(organizationId, userId, dayStart) as { runs: number };
    const traces = this.db.prepare(`SELECT COALESCE(SUM(total_tokens), 0) AS tokens, COALESCE(SUM(total_cost_usd), 0) AS cost FROM trace_runs WHERE organization_id = ? AND actor_id = ? AND start_time >= ?`).get(organizationId, userId, dayStart) as { tokens: number; cost: number };
    return { runs: jobs.runs, tokens: traces.tokens, costMicros: Math.ceil(traces.cost * 1_000_000) };
  }

  /** Returns the first exceeded limit after applying a projected usage delta. */
  check(organizationId: string, userId: string, delta: UserQuotaDelta): UserQuotaViolation | null {
    const policy = this.findForUser(organizationId, userId);
    if (!policy?.enabled) return null;
    const usage = this.usage(organizationId, userId);
    const dimensions: Array<readonly [UserQuotaViolation['dimension'], number | null, number]> = [
      ['runs', policy.dailyRuns, usage.runs + (delta.runs ?? 0)],
      ['tokens', policy.dailyTokens, usage.tokens + (delta.tokens ?? 0)],
      ['costMicros', policy.dailyCostMicros, usage.costMicros + (delta.costMicros ?? 0)],
    ];
    for (const [dimension, limit, used] of dimensions) {
      if (limit !== null && used > limit) {
        const label = dimension === 'costMicros' ? 'cost' : dimension;
        return { dimension, limit, used, message: `daily ${label} quota exceeded (${used}/${limit})` };
      }
    }
    return null;
  }

  /**
   * Holds a job's envelope of tokens and cost (micro-dollars) against its
   * person's daily quota until {@link releaseForJob}, replacing any hold the
   * job had. The envelope must fit beside the day's settled use and the holds
   * of the person's other queued or running jobs, so concurrent jobs cannot
   * each spend the same headroom. A dimension given as null is one the job
   * declares no ceiling for: it holds the person's per-run cap
   * ({@link perRunCap} of the policy's `runCapPercent`), or what is left of
   * the limit when that is less, and is refused when nothing is left. So a
   * person may run several such jobs at once until their allowance is held.
   *
   * @returns what the job now holds on each dimension the person's policy
   *   limits (null for a dimension it does not limit), or null when the
   *   person has no enabled policy and nothing is held.
   * @throws UserQuotaReservationError when the envelope does not fit.
   */
  reserveForJob(input: {
    organizationId: string;
    userId: string;
    executionJobId: string;
    tokens: number | null;
    costMicros: number | null;
    now?: Date;
  }): UserQuotaReservation | null {
    const now = input.now ?? new Date();
    const usageDay = utcDayStart(now);
    return this.db.transaction((): UserQuotaReservation | null => {
      const policy = this.findForUser(input.organizationId, input.userId);
      this.db.prepare('DELETE FROM user_quota_reservations WHERE execution_job_id = ?').run(input.executionJobId);
      if (!policy?.enabled) return null;
      const usage = this.usage(input.organizationId, input.userId, now);
      const reserved = this.holdsOn(input.organizationId, input.userId, usageDay);
      const held: UserQuotaReservation = {
        tokens: this.claim('tokens', policy.dailyTokens, usage.tokens + reserved.tokens, input.tokens, policy.runCapPercent),
        costMicros: this.claim('costMicros', policy.dailyCostMicros, usage.costMicros + reserved.costMicros, input.costMicros, policy.runCapPercent),
      };
      this.db.prepare(`
        INSERT INTO user_quota_reservations
          (id, organization_id, user_id, execution_job_id, usage_day, reserved_tokens, reserved_cost_micros, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), input.organizationId, input.userId, input.executionJobId, usageDay,
        held.tokens ?? input.tokens ?? 0, held.costMicros ?? input.costMicros ?? 0, now.toISOString());
      return held;
    })();
  }

  /**
   * What the person's queued and running jobs hold against today's quota.
   * A hold left behind by a job that has since ended is not counted.
   */
  holds(organizationId: string, userId: string, now = new Date()): UserQuotaHolds {
    return this.holdsOn(organizationId, userId, utcDayStart(now));
  }

  /** The holds of `userId`'s queued and running jobs on `usageDay`. */
  private holdsOn(organizationId: string, userId: string, usageDay: string): UserQuotaHolds {
    return this.db.prepare(`
      SELECT COUNT(*) AS jobs,
             COALESCE(SUM(r.reserved_tokens), 0) AS tokens,
             COALESCE(SUM(r.reserved_cost_micros), 0) AS costMicros
      FROM user_quota_reservations r
      INNER JOIN execution_jobs j ON j.id = r.execution_job_id
      WHERE r.organization_id = ? AND r.user_id = ? AND r.usage_day = ?
        AND j.state IN ('queued', 'running')
    `).get(organizationId, userId, usageDay) as UserQuotaHolds;
  }

  /** Release a completed attempt's reservation. Stale reservations are harmless because active jobs are scoped in reserveForJob. */
  releaseForJob(executionJobId: string): void {
    this.db.prepare('DELETE FROM user_quota_reservations WHERE execution_job_id = ?').run(executionJobId);
  }

  /**
   * What a job may hold of one dimension beside `committed` (settled use and
   * other jobs' holds): `declared` when it fits, or for a job that declares
   * no ceiling, its per-run cap ({@link perRunCap}) or all that is left when
   * that is less. Null when the dimension has no limit.
   *
   * @throws UserQuotaReservationError when the declared amount does not fit, or nothing is left.
   */
  private claim(dimension: UserQuotaViolation['dimension'], limit: number | null, committed: number, declared: number | null, runCapPercent: number): number | null {
    if (limit === null) return null;
    if (declared !== null) {
      const violation = this.limitViolation(dimension, limit, committed + declared);
      if (violation) throw new UserQuotaReservationError(violation);
      return declared;
    }
    if (committed >= limit) {
      const label = dimension === 'costMicros' ? 'cost' : dimension;
      throw new UserQuotaReservationError({ dimension, limit, used: committed, message: `daily ${label} quota used up (${committed}/${limit})` });
    }
    return Math.min(perRunCap(limit, runCapPercent), limit - committed);
  }

  private limitViolation(dimension: UserQuotaViolation['dimension'], limit: number | null, used: number): UserQuotaViolation | null {
    if (limit === null || used <= limit) return null;
    const label = dimension === 'costMicros' ? 'cost' : dimension;
    return { dimension, limit, used, message: `daily ${label} quota exceeded (${used}/${limit})` };
  }

  create(input: UserQuotaInput): UserQuota {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO user_quotas (id, organization_id, user_id, label, daily_runs, daily_tokens, daily_cost_micros, run_cap_percent, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.organizationId, input.userId, input.label, input.dailyRuns ?? null, input.dailyTokens ?? null, input.dailyCostMicros ?? null,
      input.runCapPercent ?? DEFAULT_RUN_CAP_PERCENT, (input.enabled ?? true) ? 1 : 0, now, now);
    return this.findById(id)!;
  }

  update(id: string, fields: Omit<Partial<UserQuotaInput>, 'organizationId' | 'userId'>): UserQuota | null {
    const existing = this.findById(id);
    if (!existing) return null;
    const next = {
      label: fields.label ?? existing.label,
      dailyRuns: fields.dailyRuns === undefined ? existing.dailyRuns : fields.dailyRuns,
      dailyTokens: fields.dailyTokens === undefined ? existing.dailyTokens : fields.dailyTokens,
      dailyCostMicros: fields.dailyCostMicros === undefined ? existing.dailyCostMicros : fields.dailyCostMicros,
      runCapPercent: fields.runCapPercent ?? existing.runCapPercent,
      enabled: fields.enabled ?? existing.enabled,
    };
    this.db.prepare(`UPDATE user_quotas SET label = ?, daily_runs = ?, daily_tokens = ?, daily_cost_micros = ?, run_cap_percent = ?, enabled = ?, updated_at = ? WHERE id = ?`)
      .run(next.label, next.dailyRuns, next.dailyTokens, next.dailyCostMicros, next.runCapPercent, next.enabled ? 1 : 0, new Date().toISOString(), id);
    return this.findById(id);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM user_quotas WHERE id = ?').run(id).changes > 0;
  }
}

/** The start of `now`'s UTC day, the day a person's quota counts from. */
function utcDayStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}
