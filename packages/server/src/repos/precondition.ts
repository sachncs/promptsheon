import { PRECONDITION_OUTCOMES, type Precondition, type PreconditionCheckResult } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { formatArgv, parseCommandLine } from '../preconditions/argv.js';

/** Timeout of a precondition written without one. */
const DEFAULT_TIMEOUT_SEC = 60;

/** Joins a precondition to the organization that owns its capability. */
const ORGANIZATION_JOIN = `JOIN capabilities c ON c.id = pc.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id`;

/** Restricts a statement on `preconditions` to rows of one organization's capabilities. */
const IN_ORGANIZATION = `EXISTS (
         SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE c.id = preconditions.capability_id AND w.org_id = ?
       )`;

const StoredArgvSchema = z.array(z.string());
const OutcomeSchema = z.enum(PRECONDITION_OUTCOMES);

interface PreconditionRow {
  id: string;
  capability_id: string;
  name: string;
  command: string;
  argv: string | null;
  timeout_sec: number;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_outcome: string | null;
  last_checked_at: string | null;
  last_detail: string | null;
  last_exit_code: number | null;
  last_duration_ms: number | null;
}

/** What a precondition runs and how, as written by an admin. */
export interface PreconditionInput {
  capabilityId: string;
  name: string;
  /** Already validated: a program and its arguments. */
  argv: string[];
  timeoutSec?: number;
  enabled?: boolean;
}

/** A change to a precondition; absent fields keep their value. */
export interface PreconditionChange {
  name?: string;
  argv?: string[];
  timeoutSec?: number;
  enabled?: boolean;
}

/** What {@link PreconditionRepo.convertLegacyCommands} did. */
export interface LegacyCommandConversion {
  converted: number;
  /** Preconditions whose command did not split into an argv; each is now disabled. */
  disabled: Array<{ id: string; name: string; reason: string }>;
}

function argvOf(stored: string | null): string[] {
  if (stored === null) return [];
  try {
    const parsed = StoredArgvSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function lastCheckOf(row: PreconditionRow): PreconditionCheckResult | null {
  const outcome = OutcomeSchema.safeParse(row.last_outcome);
  if (!outcome.success || row.last_checked_at === null) return null;
  return {
    outcome: outcome.data,
    checkedAt: row.last_checked_at,
    detail: row.last_detail ?? '',
    exitCode: row.last_exit_code,
    durationMs: row.last_duration_ms,
  };
}

function preconditionOf(row: PreconditionRow): Precondition {
  const argv = argvOf(row.argv);
  return {
    id: row.id,
    capabilityId: row.capability_id,
    name: row.name,
    argv,
    command: argv.length > 0 ? formatArgv(argv) : row.command,
    timeoutSec: row.timeout_sec,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastCheck: lastCheckOf(row),
  };
}

/**
 * SQLite repository for the `preconditions` table, using prepared statements.
 * Every read and write but {@link convertLegacyCommands} is scoped to one
 * organization through the precondition's capability.
 */
export class PreconditionRepo {
  constructor(private readonly db: Database.Database) {}

  /** The capability's preconditions, oldest first; none for another organization's capability. */
  findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Precondition[] {
    return (this.db.prepare(
      `SELECT pc.* FROM preconditions pc ${ORGANIZATION_JOIN}
       WHERE pc.capability_id = ? AND w.org_id = ? ORDER BY pc.created_at ASC, pc.rowid ASC`,
    ).all(capabilityId, organizationId) as PreconditionRow[]).map(preconditionOf);
  }

  /**
   * The enabled preconditions of the capability a version belongs to, in the
   * order they were added, which is the order they run in.
   */
  findEnabledForCapabilityVersionInOrg(capabilityVersionId: string, organizationId: string): Precondition[] {
    return (this.db.prepare(
      `SELECT pc.* FROM preconditions pc ${ORGANIZATION_JOIN}
       JOIN capability_versions cv ON cv.capability_id = pc.capability_id
       WHERE cv.id = ? AND w.org_id = ? AND pc.enabled = 1 ORDER BY pc.created_at ASC, pc.rowid ASC`,
    ).all(capabilityVersionId, organizationId) as PreconditionRow[]).map(preconditionOf);
  }

  /** The enabled preconditions of the organization's capability, in the order they were added, which is the order they run in. */
  findEnabledForCapabilityInOrg(capabilityId: string, organizationId: string): Precondition[] {
    return (this.db.prepare(
      `SELECT pc.* FROM preconditions pc ${ORGANIZATION_JOIN}
       WHERE pc.capability_id = ? AND w.org_id = ? AND pc.enabled = 1 ORDER BY pc.created_at ASC, pc.rowid ASC`,
    ).all(capabilityId, organizationId) as PreconditionRow[]).map(preconditionOf);
  }

  findByIdInOrg(id: string, organizationId: string): Precondition | null {
    const row = this.db.prepare(
      `SELECT pc.* FROM preconditions pc ${ORGANIZATION_JOIN} WHERE pc.id = ? AND w.org_id = ?`,
    ).get(id, organizationId) as PreconditionRow | undefined;
    return row ? preconditionOf(row) : null;
  }

  /** Adds a precondition to the organization's capability; null when the organization has no such capability. */
  createInOrg(data: PreconditionInput, organizationId: string): Precondition | null {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO preconditions (id, capability_id, name, command, argv, timeout_sec, enabled, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = ? AND w.org_id = ?
      )
    `).run(
      id, data.capabilityId, data.name, formatArgv(data.argv), JSON.stringify(data.argv),
      data.timeoutSec ?? DEFAULT_TIMEOUT_SEC, data.enabled === false ? 0 : 1, now, now,
      data.capabilityId, organizationId,
    );
    if (result.changes === 0) return null;
    return this.findByIdInOrg(id, organizationId);
  }

  /** Changes the organization's precondition; null when it has no such precondition. */
  updateInOrg(id: string, organizationId: string, data: PreconditionChange): Precondition | null {
    const existing = this.findByIdInOrg(id, organizationId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const argv = data.argv ?? existing.argv;
    this.db.prepare(
      `UPDATE preconditions SET name = ?, command = ?, argv = ?, timeout_sec = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND ${IN_ORGANIZATION}`,
    ).run(
      data.name ?? existing.name,
      data.argv ? formatArgv(data.argv) : existing.command,
      JSON.stringify(argv),
      data.timeoutSec ?? existing.timeoutSec,
      (data.enabled ?? existing.enabled) ? 1 : 0,
      now,
      id,
      organizationId,
    );
    return this.findByIdInOrg(id, organizationId);
  }

  /** Deletes the organization's precondition; false when it has no such precondition. */
  deleteInOrg(id: string, organizationId: string): boolean {
    return this.db.prepare(`DELETE FROM preconditions WHERE id = ? AND ${IN_ORGANIZATION}`).run(id, organizationId).changes > 0;
  }

  /**
   * Records the newest check of the organization's precondition. Leaves
   * `updated_at` alone: a check is not an edit, and a cached result is keyed
   * on the precondition as last edited.
   */
  recordCheckInOrg(id: string, organizationId: string, check: PreconditionCheckResult): void {
    this.db.prepare(
      `UPDATE preconditions SET last_outcome = ?, last_checked_at = ?, last_detail = ?, last_exit_code = ?, last_duration_ms = ?
       WHERE id = ? AND ${IN_ORGANIZATION}`,
    ).run(check.outcome, check.checkedAt, check.detail, check.exitCode, check.durationMs, id, organizationId);
  }

  /**
   * Splits the command line of every precondition written before argvs
   * existed (migration 133). One that splits keeps its state with its argv;
   * one that does not is disabled, with an empty argv and the reason as its
   * last check, until an admin gives it an argv. Idempotent: a converted row
   * has an argv and is not read again. Runs at startup, across every
   * organization, in one transaction.
   */
  convertLegacyCommands(): LegacyCommandConversion {
    return this.db.transaction((): LegacyCommandConversion => {
      const rows = this.db.prepare('SELECT id, name, command FROM preconditions WHERE argv IS NULL').all() as Array<{ id: string; name: string; command: string }>;
      const setArgv = this.db.prepare('UPDATE preconditions SET argv = ? WHERE id = ? AND argv IS NULL');
      const disable = this.db.prepare(
        `UPDATE preconditions SET argv = '[]', enabled = 0, last_outcome = 'refused', last_checked_at = ?, last_detail = ?,
           last_exit_code = NULL, last_duration_ms = NULL
         WHERE id = ? AND argv IS NULL`,
      );
      const now = new Date().toISOString();
      const conversion: LegacyCommandConversion = { converted: 0, disabled: [] };
      for (const row of rows) {
        const parsed = parseCommandLine(row.command);
        if (parsed.ok) {
          setArgv.run(JSON.stringify(parsed.argv), row.id);
          conversion.converted += 1;
        } else {
          const reason = `disabled when preconditions began to run without a shell: ${parsed.reason}. Give it an argv to enable it again.`;
          disable.run(now, reason, row.id);
          conversion.disabled.push({ id: row.id, name: row.name, reason: parsed.reason });
        }
      }
      return conversion;
    }).immediate();
  }
}
