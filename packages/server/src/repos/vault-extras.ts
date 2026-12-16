import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { VaultRepo } from './vault.js';
import { isDatabaseBusy } from '../db/busy.js';

/**
 * Record of an organization data export: rows per table, the SHA-256 of the
 * export file and the path it was written to on the server.
 */
export interface OrgExport {
  id: string;
  organizationId: string;
  createdBy: string;
  rowCount: Record<string, number>;
  sha256: string;
  blobPath: string;
  createdAt: string;
}

/** One row of an organization export, tagged with the table it came from. */
export interface ExportedRow {
  readonly table: string;
  readonly row: Record<string, unknown>;
}

/** One exported table and the statement that reads only one organization's rows of it. */
interface ExportedTable {
  readonly table: string;
  /** Takes the organization id as its only parameter. */
  readonly sql: string;
}

/**
 * Every exported table, each read through its own organization column or its parent chain to
 * `workspaces.org_id` (the classification in test/security/tenant-tables.ts). The statements are
 * spelled out rather than assembled, so the tenant scan in tenant-schema.test.ts checks each one.
 * An equality filter never matches a NULL organization, so org-less rows stay out of every export.
 *
 * Secret material is left out on purpose: vault secrets are listed without their ciphertext, and
 * API keys (whose hashes authenticate) are not exported. Signing keys hold only public keys.
 */
const EXPORTED_TABLES: readonly ExportedTable[] = [
  { table: 'workspaces', sql: 'SELECT w.* FROM workspaces w WHERE w.org_id = ? ORDER BY w.rowid' },
  {
    table: 'projects',
    sql: `SELECT p.* FROM projects p
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY p.rowid`,
  },
  {
    table: 'capabilities',
    sql: `SELECT c.* FROM capabilities c
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY c.rowid`,
  },
  {
    table: 'capability_versions',
    sql: `SELECT cv.* FROM capability_versions cv
          JOIN capabilities c ON c.id = cv.capability_id
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY cv.rowid`,
  },
  {
    table: 'releases',
    sql: `SELECT r.* FROM releases r
          JOIN capabilities c ON c.id = r.capability_id
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY r.rowid`,
  },
  {
    table: 'release_transitions',
    sql: `SELECT rt.* FROM release_transitions rt
          JOIN releases r ON r.id = rt.release_id
          JOIN capabilities c ON c.id = r.capability_id
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY rt.rowid`,
  },
  {
    table: 'eval_suites',
    sql: `SELECT s.* FROM eval_suites s
          JOIN capabilities c ON c.id = s.capability_id
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY s.rowid`,
  },
  {
    table: 'eval_suite_versions',
    sql: `SELECT sv.* FROM eval_suite_versions sv
          JOIN eval_suites s ON s.id = sv.suite_id
          JOIN capabilities c ON c.id = s.capability_id
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY sv.rowid`,
  },
  {
    table: 'human_review_queue',
    sql: `SELECT q.* FROM human_review_queue q
          JOIN eval_suites s ON s.id = q.suite_id
          JOIN capabilities c ON c.id = s.capability_id
          JOIN projects p ON p.id = c.project_id
          JOIN workspaces w ON w.id = p.workspace_id
          WHERE w.org_id = ? ORDER BY q.rowid`,
  },
  {
    table: 'repositories',
    sql: `SELECT r.* FROM repositories r
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY r.rowid`,
  },
  {
    table: 'branches',
    sql: `SELECT b.* FROM branches b
          JOIN repositories r ON r.id = b.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY b.rowid`,
  },
  {
    table: 'tags',
    sql: `SELECT t.* FROM tags t
          JOIN repositories r ON r.id = t.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY t.rowid`,
  },
  {
    table: 'repo_trees',
    sql: `SELECT t.* FROM repo_trees t
          JOIN repositories r ON r.id = t.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY t.rowid`,
  },
  {
    // Blobs are shared by content hash, so only those this organization's trees point at.
    table: 'repo_blobs',
    sql: `SELECT b.* FROM repo_blobs b
          WHERE b.oid IN (
            SELECT t.blob_oid FROM repo_trees t
            JOIN repositories r ON r.id = t.repository_id
            JOIN workspaces w ON w.id = r.workspace_id
            WHERE w.org_id = ?
          ) ORDER BY b.oid`,
  },
  {
    table: 'repo_pinned_trees',
    sql: `SELECT t.* FROM repo_pinned_trees t
          JOIN repositories r ON r.id = t.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY t.rowid`,
  },
  {
    table: 'repo_commit_trees',
    sql: `SELECT t.* FROM repo_commit_trees t
          JOIN repositories r ON r.id = t.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY t.rowid`,
  },
  {
    table: 'repo_commits',
    sql: `SELECT rc.* FROM repo_commits rc
          JOIN repositories r ON r.id = rc.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY rc.rowid`,
  },
  {
    table: 'merge_requests',
    sql: `SELECT m.* FROM merge_requests m
          JOIN repositories r ON r.id = m.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY m.rowid`,
  },
  {
    table: 'merge_request_approvals',
    sql: `SELECT a.* FROM merge_request_approvals a
          JOIN merge_requests m ON m.id = a.merge_request_id
          JOIN repositories r ON r.id = m.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY a.rowid`,
  },
  {
    table: 'merge_request_comments',
    sql: `SELECT mc.* FROM merge_request_comments mc
          JOIN merge_requests m ON m.id = mc.merge_request_id
          JOIN repositories r ON r.id = m.repository_id
          JOIN workspaces w ON w.id = r.workspace_id
          WHERE w.org_id = ? ORDER BY mc.rowid`,
  },
  {
    table: 'signing_keys',
    sql: `SELECT id, organization_id, label, fingerprint, public_key_pem, created_by, created_at, deactivated_at
          FROM signing_keys WHERE organization_id = ? ORDER BY rowid`,
  },
  {
    table: 'vault_secrets',
    sql: `SELECT id, organization_id, name, fingerprint, created_by, created_at, rotated_at
          FROM vault_secrets WHERE organization_id = ? ORDER BY rowid`,
  },
];

/**
 * Organisation export. A purge request is recorded by the vault routes on
 * the audit chain itself, so it is hash-linked like every other entry.
 *
 * An export is a JSON Lines file of the organization's rows (see EXPORTED_TABLES), one
 * `{ table, row }` object per line, written under the export directory the caller names. Its
 * SHA-256 is the digest of the file's bytes, so anyone holding the file can check it against the
 * recorded export.
 */
export class OrgExportService {
  constructor(
    public readonly db: Database.Database,
    public readonly vaultRepo: VaultRepo,
  ) {}

  /**
   * Every exported row of `organizationId`, table by table in a fixed order. Holds no other
   * organization's rows, no org-less rows and no secret material.
   */
  rows(organizationId: string): ExportedRow[] {
    return EXPORTED_TABLES.flatMap(({ table, sql }) =>
      (this.db.prepare(sql).all(organizationId) as Array<Record<string, unknown>>).map((row) => ({ table, row })),
    );
  }

  /**
   * Writes `organizationId`'s rows (see {@link rows}) to a new file `<id>.jsonl` in `directory`,
   * created if missing and readable by the server's user only, then records the export. A file
   * whose export could not be recorded is removed, so every file left has its record.
   *
   * `recordWith` runs the write of the export's record; a caller passes one to make that write part
   * of a wider transaction, such as one that also appends the export's audit entry. It must call
   * `save` synchronously and throw when the record is not kept.
   *
   * @throws when the file cannot be written or the export cannot be recorded; a refusal because the
   * database is locked is thrown unwrapped (see {@link isDatabaseBusy}).
   */
  async exportAll(
    organizationId: string,
    createdBy: string,
    directory: string,
    recordWith: (save: () => void, record: OrgExport) => void = (save) => save(),
  ): Promise<OrgExport> {
    const rowCount: Record<string, number> = Object.fromEntries(EXPORTED_TABLES.map(({ table }) => [table, 0]));
    const lines: string[] = [];
    for (const exported of this.rows(organizationId)) {
      rowCount[exported.table] = (rowCount[exported.table] ?? 0) + 1;
      lines.push(JSON.stringify(exported));
    }
    const content = lines.join('\n');
    const id = randomUUID();
    const blobPath = join(directory, `${id}.jsonl`);
    // The file holds the organization's whole data set: only the server's user may read it.
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(blobPath, content, { flag: 'wx', mode: 0o600 });
    const record: OrgExport = {
      id,
      organizationId,
      createdBy,
      rowCount,
      sha256: createHash('sha256').update(content).digest('hex'),
      blobPath,
      createdAt: new Date().toISOString(),
    };
    try {
      recordWith(() => this.recordExport(record), record);
    } catch (error) {
      await rm(blobPath, { force: true });
      // A locked database kept nothing and the export may simply be asked for again, so its
      // refusal passes through as is for the caller to answer as busy.
      if (isDatabaseBusy(error)) throw error;
      throw new Error(`organization export ${id} could not be recorded`, { cause: error });
    }
    return record;
  }

  private recordExport(record: OrgExport): void {
    this.db
      .prepare(
        `INSERT INTO org_exports (id, organization_id, created_by, row_count, sha256, blob_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.organizationId,
        record.createdBy,
        JSON.stringify(record.rowCount),
        record.sha256,
        record.blobPath,
        record.createdAt,
      );
  }
}

/** One day of an organization's model spend billed to one capability or platform agent. */
export interface CostRollup {
  /** What the spend was billed to: a capability's id, or a platform agent's label such as `intent-planner`. */
  capabilityId: string;
  /** The capability's name; null when `capabilityId` is a platform agent's label or names no capability of the organization. */
  capabilityName: string | null;
  /** UTC date, `YYYY-MM-DD`. */
  day: string;
  /** The day's booked spend in millionths of a US dollar, rounded to the nearest. */
  costMicros: number;
  /** Model calls booked that day. */
  calls: number;
}

interface CostRollupRow {
  capability_id: string;
  capability_name: string | null;
  day: string;
  cost_usd: number;
  calls: number;
}

/**
 * Reads the daily spend rollups. They are written only by
 * {@link import('./cost-ledger.js').SqliteCostLedger}, as it books each model
 * call, so they agree with the spend the caps and spend alerts count.
 */
export class CostRollupRepo {
  constructor(public readonly db: Database.Database) {}

  /** The organization's rollups of the last `days` days (today included), oldest day first. */
  rollupsForOrg(organizationId: string, days: number): CostRollup[] {
    const rows = this.db
      .prepare(
        `SELECT cr.capability_id, c.name AS capability_name, cr.day, cr.cost_usd, cr.calls
         FROM capability_cost_rollups cr
         LEFT JOIN capabilities c ON c.id = cr.capability_id
           AND EXISTS (SELECT 1 FROM projects p JOIN workspaces w ON w.id = p.workspace_id
                       WHERE p.id = c.project_id AND w.org_id = cr.org_id)
         WHERE cr.org_id = ?
           AND cr.day >= date('now', ?)
         ORDER BY cr.day ASC, cr.cost_usd DESC, cr.capability_id ASC`,
      )
      .all(organizationId, `-${days} days`) as CostRollupRow[];
    return rows.map((r) => ({
      capabilityId: r.capability_id,
      capabilityName: r.capability_name,
      day: r.day,
      costMicros: Math.round(r.cost_usd * 1_000_000),
      calls: r.calls,
    }));
  }
}
