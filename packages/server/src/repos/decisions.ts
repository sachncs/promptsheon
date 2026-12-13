import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** How far an organization lets the platform act on its own, from least to most. */
export const AUTONOMY_LEVELS = ['observe', 'propose', 'auto-canary', 'auto-promote'] as const;
/** One of {@link AUTONOMY_LEVELS}. */
export type AutonomyLevel = typeof AUTONOMY_LEVELS[number];

/** Who made a decision: a person, or the platform acting on its own. */
export type DecisionActorKind = 'person' | 'platform';

/** One decision about what an organization's agents are or may do. */
export interface DecisionRecord {
  id: string;
  actorKind: DecisionActorKind;
  actorId: string;
  action: string;
  subjectKind: string;
  subjectId: string;
  reason: string;
  evidence: Record<string, unknown>;
  autonomyLevel: AutonomyLevel | null;
  costUsd: number;
  /** True when the platform acted on a standing instruction, such as a schedule, rather than deciding on its own. */
  scheduled: boolean;
  createdAt: string;
}

/** What a caller states to record a decision. */
export type NewDecision = Omit<DecisionRecord, 'id' | 'createdAt' | 'autonomyLevel' | 'costUsd' | 'scheduled'> & { autonomyLevel?: AutonomyLevel | null; costUsd?: number; scheduled?: boolean };

/** An organization's autonomy settings and brakes. */
export interface AutonomySettings {
  level: AutonomyLevel;
  maxActionsPerDay: number;
  maxSpendUsdPerDay: number;
  /** Whether scheduled work counts toward the daily caps; rollbacks and rotations always do. */
  countScheduledWork: boolean;
  /** Whether a scheduled canary rotation also needs the auto-promote level; off, the schedule alone is the instruction. */
  canaryRotationNeedsAutoPromote: boolean;
  halted: boolean;
  haltReason: string | null;
  consecutiveFailures: number;
  backoffUntil: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

/** A change to an organization's level and caps; a choice left out (`countScheduledWork`, `canaryRotationNeedsAutoPromote`) keeps the current one. */
export interface AutonomyChange {
  level: AutonomyLevel;
  maxActionsPerDay: number;
  maxSpendUsdPerDay: number;
  countScheduledWork?: boolean | undefined;
  canaryRotationNeedsAutoPromote?: boolean | undefined;
}

/** Settings of an organization that never changed them: observe only. */
export const DEFAULT_AUTONOMY: AutonomySettings = {
  level: 'observe', maxActionsPerDay: 20, maxSpendUsdPerDay: 5, countScheduledWork: true, canaryRotationNeedsAutoPromote: false, halted: false, haltReason: null,
  consecutiveFailures: 0, backoffUntil: null, updatedBy: null, updatedAt: null,
};

const DecisionRowSchema = z.object({
  id: z.string(),
  actorKind: z.enum(['person', 'platform']),
  actorId: z.string(),
  action: z.string(),
  subjectKind: z.string(),
  subjectId: z.string(),
  reason: z.string(),
  evidence: z.string().transform((text) => z.record(z.string(), z.unknown()).parse(JSON.parse(text))),
  autonomyLevel: z.enum(AUTONOMY_LEVELS).nullable(),
  costUsd: z.number(),
  scheduled: z.number().int().transform((value) => value === 1),
  createdAt: z.string(),
});

const SettingsRowSchema = z.object({
  level: z.enum(AUTONOMY_LEVELS),
  maxActionsPerDay: z.number().int(),
  maxSpendUsdPerDay: z.number(),
  countScheduledWork: z.number().int().transform((value) => value === 1),
  canaryRotationNeedsAutoPromote: z.number().int().transform((value) => value === 1),
  halted: z.number().int().transform((value) => value === 1),
  haltReason: z.string().nullable(),
  consecutiveFailures: z.number().int(),
  backoffUntil: z.string().nullable(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

const DECISION_COLUMNS = `id, actor_kind AS actorKind, actor_id AS actorId, action, subject_kind AS subjectKind, subject_id AS subjectId,
  reason, evidence, autonomy_level AS autonomyLevel, cost_usd AS costUsd, scheduled, created_at AS createdAt`;
const SETTINGS_COLUMNS = `level, max_actions_per_day AS maxActionsPerDay, max_spend_usd_per_day AS maxSpendUsdPerDay,
  count_scheduled_work AS countScheduledWork, canary_rotation_needs_auto_promote AS canaryRotationNeedsAutoPromote, halted,
  halt_reason AS haltReason, consecutive_failures AS consecutiveFailures, backoff_until AS backoffUntil, updated_by AS updatedBy, updated_at AS updatedAt`;

/**
 * Persistence of decision records and autonomy settings, every read and
 * write scoped to one organization.
 */
export class DecisionStore {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  record(organizationId: string, decision: NewDecision): DecisionRecord {
    const id = randomUUID();
    const createdAt = this.now().toISOString();
    const scheduled = decision.scheduled ?? false;
    this.db.prepare(`INSERT INTO decision_records (id, organization_id, actor_kind, actor_id, action, subject_kind, subject_id, reason, evidence, autonomy_level, cost_usd, scheduled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, organizationId, decision.actorKind, decision.actorId, decision.action, decision.subjectKind, decision.subjectId, decision.reason,
        JSON.stringify(decision.evidence), decision.autonomyLevel ?? null, decision.costUsd ?? 0, scheduled ? 1 : 0, createdAt);
    return { ...decision, id, createdAt, autonomyLevel: decision.autonomyLevel ?? null, costUsd: decision.costUsd ?? 0, scheduled };
  }

  /**
   * Closes out a decision once its action ended: replaces the reserved cost
   * with what was actually spent and adds the outcome to its evidence.
   * Returns false when no such decision exists in the organization.
   */
  complete(organizationId: string, id: string, costUsd: number, outcome: Record<string, unknown>): boolean {
    const row = this.db.prepare('SELECT evidence FROM decision_records WHERE id = ? AND organization_id = ?').get(id, organizationId);
    if (row === undefined) return false;
    const evidence = DecisionRowSchema.shape.evidence.parse(z.object({ evidence: z.string() }).parse(row).evidence);
    this.db.prepare('UPDATE decision_records SET cost_usd = ?, evidence = ? WHERE id = ? AND organization_id = ?')
      .run(costUsd, JSON.stringify({ ...evidence, outcome }), id, organizationId);
    return true;
  }

  /** One decision of the organization; null for an unknown id or another organization's. */
  find(organizationId: string, id: string): DecisionRecord | null {
    const row = this.db.prepare(`SELECT ${DECISION_COLUMNS} FROM decision_records WHERE id = ? AND organization_id = ?`).get(id, organizationId);
    return row === undefined ? null : DecisionRowSchema.parse(row);
  }

  /**
   * Adds the outcome to a decision that has none yet, in one statement, so
   * of two people settling the same decision at once exactly one succeeds.
   * Returns false when the decision is unknown or already settled.
   */
  settleOnce(organizationId: string, id: string, outcome: Record<string, unknown>): boolean {
    const result = this.db.prepare(`UPDATE decision_records SET evidence = json_set(evidence, '$.outcome', json(?))
      WHERE id = ? AND organization_id = ? AND json_type(evidence, '$.outcome') IS NULL`).run(JSON.stringify(outcome), id, organizationId);
    return result.changes === 1;
  }

  /**
   * The organization's decisions, newest first, optionally about one subject.
   * Callers take the first match as the latest decision of a kind, so
   * decisions recorded within one millisecond (same `created_at`, random ids)
   * are ordered by insertion (`rowid`).
   */
  list(organizationId: string, options: { subjectKind?: string; subjectId?: string; limit: number }): DecisionRecord[] {
    const filters = ['organization_id = ?'];
    const values: unknown[] = [organizationId];
    if (options.subjectKind !== undefined) { filters.push('subject_kind = ?'); values.push(options.subjectKind); }
    if (options.subjectId !== undefined) { filters.push('subject_id = ?'); values.push(options.subjectId); }
    return this.db.prepare(`SELECT ${DECISION_COLUMNS} FROM decision_records WHERE ${filters.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...values, options.limit).map((row) => DecisionRowSchema.parse(row));
  }

  /**
   * How many actions the platform took since `since`, and what they spent;
   * scheduled work only when `includeScheduled`.
   */
  platformActivitySince(organizationId: string, since: Date, includeScheduled = true): { actions: number; spentUsd: number } {
    const row = z.object({ actions: z.number(), spentUsd: z.number().nullable() }).parse(this.db.prepare(
      `SELECT COUNT(*) AS actions, SUM(cost_usd) AS spentUsd FROM decision_records
        WHERE organization_id = ? AND actor_kind = 'platform' AND created_at >= ? AND (? = 1 OR scheduled = 0)`,
    ).get(organizationId, since.toISOString(), includeScheduled ? 1 : 0));
    return { actions: row.actions, spentUsd: row.spentUsd ?? 0 };
  }

  settings(organizationId: string): AutonomySettings {
    const row = this.db.prepare(`SELECT ${SETTINGS_COLUMNS} FROM autonomy_settings WHERE organization_id = ?`).get(organizationId);
    return row === undefined ? DEFAULT_AUTONOMY : SettingsRowSchema.parse(row);
  }

  /**
   * Changes the level and caps, and each choice that is given: whether
   * scheduled work counts toward the caps, and whether canary rotations need
   * the auto-promote level. The brakes (halt, backoff) are left as they are.
   */
  configure(organizationId: string, change: AutonomyChange, userId: string): AutonomySettings {
    const count = asFlag(change.countScheduledWork);
    const rotation = asFlag(change.canaryRotationNeedsAutoPromote);
    this.db.prepare(`INSERT INTO autonomy_settings (organization_id, level, max_actions_per_day, max_spend_usd_per_day, count_scheduled_work,
        canary_rotation_needs_auto_promote, updated_by, updated_at)
      VALUES (?, ?, ?, ?, COALESCE(?, 1), COALESCE(?, 0), ?, ?)
      ON CONFLICT (organization_id) DO UPDATE SET level = excluded.level, max_actions_per_day = excluded.max_actions_per_day,
        max_spend_usd_per_day = excluded.max_spend_usd_per_day, count_scheduled_work = COALESCE(?, count_scheduled_work),
        canary_rotation_needs_auto_promote = COALESCE(?, canary_rotation_needs_auto_promote),
        updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(organizationId, change.level, change.maxActionsPerDay, change.maxSpendUsdPerDay, count, rotation, userId, this.now().toISOString(), count, rotation);
    return this.settings(organizationId);
  }

  /** Sets or clears the kill switch; clearing it also clears any backoff. */
  setHalted(organizationId: string, halted: boolean, reason: string | null, userId: string): AutonomySettings {
    this.db.prepare(`INSERT INTO autonomy_settings (organization_id, halted, halt_reason, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (organization_id) DO UPDATE SET halted = excluded.halted, halt_reason = excluded.halt_reason, updated_by = excluded.updated_by,
        updated_at = excluded.updated_at, consecutive_failures = CASE WHEN excluded.halted = 0 THEN 0 ELSE consecutive_failures END,
        backoff_until = CASE WHEN excluded.halted = 0 THEN NULL ELSE backoff_until END`)
      .run(organizationId, halted ? 1 : 0, reason, userId, this.now().toISOString());
    return this.settings(organizationId);
  }

  /** Records how an autonomous action ended: a failure extends the backoff, a success clears it. */
  recordOutcome(organizationId: string, succeeded: boolean, backoffUntil: (failures: number) => Date): void {
    const failures = succeeded ? 0 : this.settings(organizationId).consecutiveFailures + 1;
    const until = succeeded ? null : backoffUntil(failures).toISOString();
    this.db.prepare(`INSERT INTO autonomy_settings (organization_id, consecutive_failures, backoff_until, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (organization_id) DO UPDATE SET consecutive_failures = excluded.consecutive_failures, backoff_until = excluded.backoff_until`)
      .run(organizationId, failures, until, this.now().toISOString());
  }
}

/** A choice as its column stores it; `null` when it was left out, so the stored value stays. */
function asFlag(choice: boolean | undefined): 0 | 1 | null {
  return choice === undefined ? null : choice ? 1 : 0;
}
