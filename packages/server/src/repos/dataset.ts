import type { Dataset, DatasetCase } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { camelize, type Paginated } from './base.js';

const CountRowSchema = z.object({ count: z.number().int().nonnegative() });

/** A `datasets` row as the domain type; `sealed` is stored as 0 or 1. */
function toDataset(row: Record<string, unknown>): Dataset {
  return { ...(camelize(row) as unknown as Omit<Dataset, 'sealed'>), sealed: row['sealed'] === 1 };
}

/** SQLite repository for the `datasets` table, using prepared statements. */
export class DatasetRepo {
  constructor(private readonly db: Database.Database) {}

  findByCapabilityId(capabilityId: string): Dataset[] {
    return this.db.prepare('SELECT * FROM datasets WHERE capability_id = ?')
      .all(capabilityId).map((row) => toDataset(row as Record<string, unknown>));
  }

  findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Dataset[] {
    return this.db.prepare(
      `SELECT d.* FROM datasets d
       JOIN capabilities c ON c.id = d.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE d.capability_id = ? AND w.org_id = ? ORDER BY d.created_at DESC`,
    ).all(capabilityId, organizationId).map((row) => toDataset(row as Record<string, unknown>));
  }

  /** A page of the organization's datasets, newest first, optionally of one capability. */
  findManyInOrg(organizationId: string, opts: { page: number; pageSize: number; capabilityId?: string | undefined }): Paginated<Dataset> {
    const joins = `
      FROM datasets d
      JOIN capabilities c ON c.id = d.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE w.org_id = ?${opts.capabilityId ? ' AND d.capability_id = ?' : ''}`;
    const params = [organizationId, opts.capabilityId].filter((value): value is string => Boolean(value));
    const total = CountRowSchema.parse(this.db.prepare(`SELECT COUNT(*) AS count ${joins}`).get(...params)).count;
    const rows = this.db.prepare(`SELECT d.* ${joins} ORDER BY d.created_at DESC, d.id LIMIT ? OFFSET ?`)
      .all(...params, opts.pageSize, (opts.page - 1) * opts.pageSize) as Array<Record<string, unknown>>;
    return { items: rows.map((row) => toDataset(row)), total };
  }

  findByIdInOrg(id: string, organizationId: string): Dataset | null {
    const row = this.db.prepare(
      `SELECT d.* FROM datasets d
       JOIN capabilities c ON c.id = d.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE d.id = ? AND w.org_id = ?`,
    ).get(id, organizationId) as Record<string, unknown> | undefined;
    return row ? toDataset(row) : null;
  }

  /** Create a dataset under one of the organization's capabilities; null when it has no such capability. */
  createInOrg(data: { capabilityId: string; name: string; description?: string; sealed?: boolean }, organizationId: string): Dataset | null {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO datasets (id, capability_id, name, description, sealed, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = ? AND w.org_id = ?
      )
    `).run(id, data.capabilityId, data.name, data.description ?? '', data.sealed === true ? 1 : 0, now, now, data.capabilityId, organizationId);
    if (result.changes === 0) return null;
    return this.findByIdInOrg(id, organizationId);
  }

  create(data: { capabilityId: string; name: string; description?: string }): Dataset {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO datasets (id, capability_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, data.capabilityId, data.name, data.description ?? '', now, now);
    return { id, capabilityId: data.capabilityId, name: data.name, description: data.description ?? '', sealed: false, createdAt: now, updatedAt: now };
  }

  findCases(datasetId: string): DatasetCase[] {
    return this.db.prepare('SELECT * FROM dataset_cases WHERE dataset_id = ? ORDER BY seq')
      .all(datasetId)
      .map((row) => camelize(row as Record<string, unknown>) as unknown as DatasetCase);
  }

  findCasesInOrg(datasetId: string, organizationId: string): DatasetCase[] | null {
    if (!this.findByIdInOrg(datasetId, organizationId)) return null;
    return this.findCases(datasetId);
  }

  /** A page of an organization's dataset's cases in order; null when the organization has no such dataset. */
  findCasePageInOrg(datasetId: string, organizationId: string, opts: { page: number; pageSize: number }): Paginated<DatasetCase> | null {
    if (!this.findByIdInOrg(datasetId, organizationId)) return null;
    const total = CountRowSchema.parse(this.db.prepare('SELECT COUNT(*) AS count FROM dataset_cases WHERE dataset_id = ?').get(datasetId)).count;
    const items = this.db.prepare('SELECT * FROM dataset_cases WHERE dataset_id = ? ORDER BY seq, id LIMIT ? OFFSET ?')
      .all(datasetId, opts.pageSize, (opts.page - 1) * opts.pageSize)
      .map((row) => camelize(row as Record<string, unknown>) as unknown as DatasetCase);
    return { items, total };
  }

  addCase(datasetId: string, data: { inputs: string; expected: string; description?: string }): DatasetCase {
    const id = crypto.randomUUID();
    const maxSeq = (this.db.prepare('SELECT MAX(seq) as maxSeq FROM dataset_cases WHERE dataset_id = ?').get(datasetId) as { maxSeq: number | null }).maxSeq ?? 0;
    this.db.prepare(`INSERT INTO dataset_cases (id, dataset_id, seq, inputs, expected, description) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, datasetId, maxSeq + 1, data.inputs, data.expected, data.description ?? '');
    return { id, datasetId, seq: maxSeq + 1, inputs: data.inputs, expected: data.expected, description: data.description ?? '' };
  }

  addCaseInOrg(datasetId: string, organizationId: string, data: { inputs: string; expected: string; description?: string }): DatasetCase | null {
    if (!this.findByIdInOrg(datasetId, organizationId)) return null;
    return this.addCase(datasetId, data);
  }

  /**
   * Replaces the inputs, expected answer and description of one of an
   * organization's dataset's cases, keeping its place in the dataset. Answers
   * the case before and after the change, or null when the organization has
   * no such dataset or the dataset no such case.
   */
  updateCaseInOrg(
    id: string,
    datasetId: string,
    organizationId: string,
    data: { inputs: string; expected: string; description?: string },
  ): { before: DatasetCase; after: DatasetCase } | null {
    if (!this.findByIdInOrg(datasetId, organizationId)) return null;
    const row = this.db.prepare('SELECT * FROM dataset_cases WHERE id = ? AND dataset_id = ?').get(id, datasetId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const before = camelize(row) as unknown as DatasetCase;
    const description = data.description ?? '';
    this.db.prepare('UPDATE dataset_cases SET inputs = ?, expected = ?, description = ? WHERE id = ? AND dataset_id = ?')
      .run(data.inputs, data.expected, description, id, datasetId);
    return { before, after: { ...before, inputs: data.inputs, expected: data.expected, description } };
  }

  deleteCaseInOrg(id: string, datasetId: string, organizationId: string): boolean {
    if (!this.findByIdInOrg(datasetId, organizationId)) return false;
    const result = this.db.prepare('DELETE FROM dataset_cases WHERE id = ? AND dataset_id = ?').run(id, datasetId);
    return result.changes > 0;
  }

  deleteInOrg(id: string, organizationId: string): boolean {
    if (!this.findByIdInOrg(id, organizationId)) return false;
    const result = this.db.prepare('DELETE FROM datasets WHERE id = ?').run(id);
    return result.changes > 0;
  }
}
