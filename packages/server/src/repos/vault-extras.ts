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

interface RollupRow {
  capability_id: string;
  day: string;
  input_tokens: number;
  output_tokens: number;
  cost_micros: number;
  executions: number;
}

/**
 * Cost rollups — per-(capability, day) ingest endpoint + readers.
 * The actual aggregation job is the schedulable task; this repo
 * only persists and reads.
 */
export class CostRollupRepo {
  constructor(public readonly db: Database.Database) {}

  record(
    capabilityId: string,
    day: string,
    input: number,
    output: number,
    costMicros: number,
    executions: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO capability_cost_rollups (
            capability_id, day, input_tokens, output_tokens, cost_micros, executions
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (capability_id, day) DO UPDATE SET
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cost_micros = cost_micros + excluded.cost_micros,
           executions = executions + excluded.executions`,
      )
      .run(capabilityId, day, input, output, costMicros, executions);
  }

  capabilityBelongsToOrg(capabilityId: string, organizationId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS present
         FROM capabilities c
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE c.id = ? AND w.org_id = ?`,
      )
      .get(capabilityId, organizationId) as { present: number } | undefined;
    return row?.present === 1;
  }

  forCapability(capabilityId: string, days: number): Array<{
    day: string;
    inputTokens: number;
    outputTokens: number;
    costMicros: number;
    executions: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT day, input_tokens, output_tokens, cost_micros, executions
         FROM capability_cost_rollups
         WHERE capability_id = ? AND day >= date('now', ?)
         ORDER BY day ASC`,
      )
      .all(capabilityId, `-${days} days`) as RollupRow[];
    return rows.map((r) => ({
      day: r.day,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      costMicros: r.cost_micros,
      executions: r.executions,
    }));
  }

  rollupsForOrg(organizationId: string, days: number): Array<{
    capabilityId: string;
    day: string;
    costMicros: number;
    executions: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT cr.capability_id, cr.day, cr.cost_micros, cr.executions
         FROM capability_cost_rollups cr
         JOIN capabilities c ON c.id = cr.capability_id
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE w.org_id = ?
           AND cr.day >= date('now', ?)
         ORDER BY cr.day ASC`,
      )
      .all(organizationId, `-${days} days`) as Array<{
        capability_id: string;
        day: string;
        cost_micros: number;
        executions: number;
      }>;
    return rows.map((r) => ({
      capabilityId: r.capability_id,
      day: r.day,
      costMicros: r.cost_micros,
      executions: r.executions,
    }));
  }
}
