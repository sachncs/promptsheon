import type { Schedule } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { BaseRepo, type Paginated } from './base.js';
import { nextCronFire } from '../scheduler/cron.js';

const ScheduleRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  release_id: z.string(),
  kind: z.string(),
  cron: z.string(),
  webhook_path: z.string(),
  next_fire_at: z.string(),
  last_fire_at: z.string().nullable(),
  fired_count: z.number().int().nonnegative(),
  enabled: z.union([z.number().int(), z.boolean()]),
  created_at: z.string(),
  created_by: z.string(),
});

function toSchedule(row: unknown): Schedule {
  const value = ScheduleRowSchema.parse(row);
  return {
    id: value.id,
    workspaceId: value.workspace_id,
    releaseId: value.release_id,
    kind: value.kind,
    cron: value.cron,
    webhookPath: value.webhook_path,
    nextFireAt: value.next_fire_at,
    lastFireAt: value.last_fire_at,
    firedCount: value.fired_count,
    enabled: typeof value.enabled === 'boolean' ? value.enabled : value.enabled === 1,
    createdAt: value.created_at,
    createdBy: value.created_by,
  };
}

/** A schedule that is due to fire, with the organization that owns its workspace. */
export type DueSchedule = Schedule & { organizationId: string | null };

/** SQLite repository for the `schedules` table, using prepared statements. */
export class ScheduleRepo extends BaseRepo<Schedule> {
  constructor(db: Database.Database) {
    super(db, 'schedules');
  }

  override findById(id: string): Schedule | null {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    return row ? toSchedule(row) : null;
  }

  override findMany(opts: { page: number; pageSize: number }): Paginated<Schedule> {
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.db.prepare('SELECT COUNT(*) AS count FROM schedules').get(),
    ).count;
    const rows = this.db.prepare('SELECT * FROM schedules LIMIT ? OFFSET ?')
      .all(opts.pageSize, (opts.page - 1) * opts.pageSize);
    return { items: rows.map(toSchedule), total };
  }

  /** Enabled schedules whose next fire time is at or before `now`, across every organization. */
  findDueSchedules(now: Date): DueSchedule[] {
    const rows = this.db.prepare(
      `SELECT s.*, w.org_id AS organization_id
       FROM schedules s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.enabled = 1 AND s.next_fire_at <= ?`,
    ).all(now.toISOString());
    return rows.map((row) => ({
      ...toSchedule(row),
      organizationId: z.object({ organization_id: z.string().nullable() }).parse(row).organization_id,
    }));
  }

  /** The organization's schedules (owned through their workspace), newest first, optionally of one workspace. */
  findManyInOrg(organizationId: string, opts: { page: number; pageSize: number; workspaceId?: string | undefined }): Paginated<Schedule> {
    const where = `WHERE w.org_id = ?${opts.workspaceId ? ' AND s.workspace_id = ?' : ''}`;
    const params = opts.workspaceId ? [organizationId, opts.workspaceId] : [organizationId];
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.db.prepare(
        `SELECT COUNT(*) AS count FROM schedules s JOIN workspaces w ON w.id = s.workspace_id ${where}`,
      ).get(...params),
    ).count;
    const rows = this.db.prepare(
      `SELECT s.* FROM schedules s JOIN workspaces w ON w.id = s.workspace_id
       ${where}
       ORDER BY s.created_at DESC, s.id
       LIMIT ? OFFSET ?`,
    ).all(...params, opts.pageSize, (opts.page - 1) * opts.pageSize);
    return { items: rows.map(toSchedule), total };
  }

  /** The organization's schedule `id`, or null when it does not exist in that organization. */
  findByIdInOrg(id: string, organizationId: string): Schedule | null {
    const row = this.db.prepare(
      `SELECT s.* FROM schedules s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.id = ? AND w.org_id = ?`,
    ).get(id, organizationId);
    return row ? toSchedule(row) : null;
  }

  /** Whether `releaseId` is a release of a capability inside `workspaceId`, and that workspace belongs to the organization. */
  isReleaseInWorkspaceOfOrg(releaseId: string, workspaceId: string, organizationId: string): boolean {
    return this.db.prepare(
      `SELECT 1 FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.id = ? AND w.id = ? AND w.org_id = ?`,
    ).get(releaseId, workspaceId, organizationId) !== undefined;
  }

  findByReleaseId(releaseId: string): Schedule[] {
    const rows = this.db.prepare('SELECT * FROM schedules WHERE release_id = ?')
      .all(releaseId);
    return rows.map(toSchedule);
  }

  create(data: { workspaceId: string; releaseId: string; kind: string; cron: string; enabled?: boolean }): Schedule {
    const id = crypto.randomUUID();
    const now = new Date();
    const nowIso = now.toISOString();
    const nextFireAt = nextCronFire(data.cron, now).toISOString();
    const enabled = data.enabled ?? true;
    this.db.prepare(`INSERT INTO schedules (id, workspace_id, release_id, kind, cron, enabled, created_at, next_fire_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, data.workspaceId, data.releaseId, data.kind, data.cron, enabled ? 1 : 0, nowIso, nextFireAt);
    return {
      id, workspaceId: data.workspaceId, releaseId: data.releaseId, kind: data.kind, cron: data.cron,
      webhookPath: '', nextFireAt, lastFireAt: null, firedCount: 0,
      enabled, createdAt: nowIso, createdBy: '',
    };
  }

  update(id: string, data: Partial<Pick<Schedule, 'cron' | 'enabled' | 'nextFireAt'>>): Schedule | null {
    const existing = this.findById(id);
    if (!existing) return null;
    const cron = data.cron ?? existing.cron;
    const enabled = data.enabled ?? existing.enabled;
    const nextFireAt = data.nextFireAt ?? (data.cron ? nextCronFire(cron, new Date()).toISOString() : existing.nextFireAt);
    this.db.prepare(`UPDATE schedules SET cron = ?, enabled = ?, next_fire_at = ? WHERE id = ?`)
      .run(cron, enabled ? 1 : 0, nextFireAt, id);
    return { ...existing, cron, enabled, nextFireAt };
  }

  advance(id: string, firedAt: Date): Schedule | null {
    const existing = this.findById(id);
    if (!existing) return null;
    const nextFireAt = nextCronFire(existing.cron, firedAt).toISOString();
    const lastFireAt = firedAt.toISOString();
    const firedCount = existing.firedCount + 1;
    this.db.prepare(
      `UPDATE schedules
       SET last_fire_at = ?, fired_count = ?, next_fire_at = ?
       WHERE id = ?`,
    ).run(lastFireAt, firedCount, nextFireAt, id);
    return { ...existing, lastFireAt, firedCount, nextFireAt };
  }
}
