import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Org, OrgMember, OrgRole, Team, TeamMember } from '@promptsheon/shared';
import type { Paginated } from './base.js';

/** Placeholder organization migration 025 creates for rows that predate organizations. */
const LEGACY_PLACEHOLDER_ORG_ID = 'legacy';

/** The roles a membership row may hold. */
const OrgRoleSchema: z.ZodType<OrgRole> = z.enum(['admin', 'approver', 'editor', 'viewer']);

/** SQLite repository for the `orgs` table, using prepared statements. */
export class OrgRepo {
  constructor(private readonly db: Database.Database) {}

  /** The organization `id`; the id is the organization, so the caller checks it is theirs. */
  findById(id: string): Org | null {
    const row = this.db.prepare('SELECT * FROM orgs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * One page of every organization, oldest first. Only for the development system principal
   * (routes/org-team.ts), which exists while authentication is disabled; members list theirs
   * through {@link findManyForIds}.
   */
  findMany(opts: { page: number; pageSize: number }): Paginated<Org> {
    const total = z.object({ count: z.number().int().nonnegative() })
      .parse(this.db.prepare('SELECT COUNT(*) as count FROM orgs').get()).count;
    const rows = this.db.prepare('SELECT * FROM orgs LIMIT ? OFFSET ?')
      .all(opts.pageSize, (opts.page - 1) * opts.pageSize) as Record<string, unknown>[];
    return { items: rows.map((row) => this.mapRow(row)), total };
  }

  /**
   * Return the most recently created organization for local system sessions.
   * Organizations created within one millisecond share `created_at` and have
   * random ids, so the tiebreak is insertion order (`rowid`).
   */
  findLatest(): Org | null {
    const row = this.db
      .prepare('SELECT * FROM orgs ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * The id of the only organization, or null when there is none or several.
   * The built-in `legacy` placeholder (migration 025) counts only when it is
   * the sole organization, matching the backfill of migration 078. Data
   * written before it was organization-scoped may be assigned to this
   * organization alone, since no other tenant can own it.
   */
  findSoleOrganizationId(): string | null {
    const ids = this.db.prepare('SELECT id FROM orgs ORDER BY id LIMIT 3').all()
      .map((row) => z.object({ id: z.string() }).parse(row).id);
    const tenants = ids.filter((id) => id !== LEGACY_PLACEHOLDER_ORG_ID);
    if (tenants.length === 1) return tenants[0] ?? null;
    return tenants.length === 0 && ids.length === 1 ? LEGACY_PLACEHOLDER_ORG_ID : null;
  }

  create(data: { name: string; slug: string }): Org {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, data.name, data.slug, now, now);
    return { id, name: data.name, slug: data.slug, createdAt: now, updatedAt: now };
  }

  update(id: string, data: Partial<Pick<Org, 'name' | 'slug'>>): Org | null {
    const existing = this.findById(id);
    if (!existing) return null;
    const merged = { ...existing, ...data, updatedAt: new Date().toISOString() };
    this.db.prepare(`UPDATE orgs SET name = ?, slug = ?, updated_at = ? WHERE id = ?`)
      .run(merged.name, merged.slug, merged.updatedAt, id);
    return merged;
  }

  findManyForIds(ids: string[]): Org[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM orgs WHERE id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`)
      .all(...ids) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row));
  }

  private mapRow(row: Record<string, unknown>): Org {
    return {
      id: String(row['id']),
      name: String(row['name']),
      slug: String(row['slug']),
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }
}

/** SQLite repository for the `teams` table, using prepared statements. */
export class TeamRepo {
  constructor(private readonly db: Database.Database) {}

  findByOrgId(orgId: string): Team[] {
    return this.db.prepare('SELECT * FROM teams WHERE org_id = ?').all(orgId) as Team[];
  }

  create(data: { orgId: string; name: string }): Team {
    const id = randomUUID();
    const now = new Date().toISOString();
    const slug = data.name.toLowerCase().replace(/\s+/g, '-');
    this.db.prepare(
      `INSERT INTO teams (id, org_id, name, organisation_id, slug, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?)`,
    ).run(id, data.orgId, data.name, data.orgId, slug, now, now);
    return { id, orgId: data.orgId, name: data.name, createdAt: now };
  }
}

/**
 * Outcome of removing a membership that must keep the organization administered: it was
 * removed, the user holds no membership there, or it was refused because the user is the
 * organization's last admin.
 */
export type MembershipRemoval = 'removed' | 'not-member' | 'last-admin';

/** SQLite repository for the `org_members` table, using prepared statements. */
export class MembershipRepo {
  constructor(private db: Database.Database) {}

  /**
   * Adds the membership, or sets its role when it exists. Unguarded: it may demote an
   * organization's last admin, so routes that change an existing member's role use
   * {@link setRoleKeepingAdmin}; this is for creating members.
   */
  addOrgMember(orgId: string, userId: string, role: OrgRole): OrgMember {
    // An update, then an insert when no row was updated, rather than an UPSERT: the UPSERT's
    // conflict clause overrides the `INSERT OR IGNORE` of the install-onboarding trigger that a
    // promotion to admin fires, so promoting an existing member failed on its unique key.
    return this.db.transaction((): OrgMember => {
      const existing = this.db.prepare('SELECT joined_at FROM org_members WHERE org_id = ? AND user_id = ?')
        .get(orgId, userId) as { joined_at: string } | undefined;
      if (existing) {
        this.db.prepare('UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?').run(role, orgId, userId);
        return { orgId, userId, role, joinedAt: existing.joined_at };
      }
      const joinedAt = new Date().toISOString();
      this.db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
        .run(orgId, userId, role, joinedAt);
      return { orgId, userId, role, joinedAt };
    })();
  }

  /**
   * Removes the membership. Unguarded: it may remove an organization's last admin, so routes use
   * {@link removeKeepingAdmin}.
   */
  removeOrgMember(orgId: string, userId: string): boolean {
    const result = this.db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?')
      .run(orgId, userId);
    return result.changes > 0;
  }

  /**
   * Sets the user's role in the organization, adding the membership when absent, unless the user
   * is its last admin and `role` is not admin. The check and the write run in one immediate
   * transaction (a savepoint inside a caller's), so two concurrent demotions of the last two
   * admins cannot both pass the check.
   *
   * @returns the membership as stored, or `'last-admin'` when refused
   */
  setRoleKeepingAdmin(orgId: string, userId: string, role: OrgRole): OrgMember | 'last-admin' {
    return this.db.transaction((): OrgMember | 'last-admin' => {
      if (role !== 'admin' && this.isLastAdmin(orgId, userId)) return 'last-admin';
      return this.addOrgMember(orgId, userId, role);
    }).immediate();
  }

  /**
   * Removes the user's membership unless they are the organization's last admin, checking and
   * deleting in one immediate transaction as {@link setRoleKeepingAdmin} does.
   */
  removeKeepingAdmin(orgId: string, userId: string): MembershipRemoval {
    return this.db.transaction((): MembershipRemoval => {
      if (this.isLastAdmin(orgId, userId)) return 'last-admin';
      return this.removeOrgMember(orgId, userId) ? 'removed' : 'not-member';
    }).immediate();
  }

  /** Whether the user is an admin of the organization and no other member is. */
  private isLastAdmin(orgId: string, userId: string): boolean {
    if (this.findOrgRole(orgId, userId) !== 'admin') return false;
    const row = z.object({ others: z.number().int() }).parse(this.db
      .prepare("SELECT COUNT(*) AS others FROM org_members WHERE org_id = ? AND role = 'admin' AND user_id <> ?")
      .get(orgId, userId));
    return row.others === 0;
  }

  findOrgMembers(orgId: string): OrgMember[] {
    const rows = this.db.prepare('SELECT * FROM org_members WHERE org_id = ?').all(orgId) as Array<{
      org_id: string;
      user_id: string;
      role: string;
      joined_at: string;
    }>;
    return rows.map((row) => ({
      orgId: row.org_id,
      userId: row.user_id,
      role: row.role as OrgRole,
      joinedAt: row.joined_at,
    }));
  }

  /** The organizations a user belongs to, in the order they joined; callers that take the first rely on it. */
  findOrgsForUser(userId: string): string[] {
    return (this.db.prepare('SELECT org_id FROM org_members WHERE user_id = ? ORDER BY joined_at ASC, rowid ASC')
      .all(userId) as Array<{ org_id: string }>).map((r) => r.org_id);
  }

  /**
   * Whether the user already belongs to the organization: it is their home organization
   * (`users.org_id`) or they hold a membership there. An organization admin may set the role only of
   * such a user; a user from another tenant joins only through SCIM provisioning, where the
   * identity provider vouches for them by email.
   */
  belongsToOrg(userId: string, orgId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS present FROM users WHERE id = ? AND org_id = ?
      UNION ALL
      SELECT 1 AS present FROM org_members WHERE user_id = ? AND org_id = ?
      LIMIT 1
    `).get(userId, orgId, userId, orgId) as { present: number } | undefined;
    return row !== undefined;
  }

  /**
   * The user's current role in the organization, or null when they hold no
   * membership there. A stored role outside the known set is treated as no
   * membership, so a corrupted row never grants access.
   */
  findOrgRole(orgId: string, userId: string): OrgRole | null {
    const row = this.db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?')
      .get(orgId, userId) as { role: unknown } | undefined;
    const parsed = OrgRoleSchema.safeParse(row?.role);
    return parsed.success ? parsed.data : null;
  }

  userHasOrgRole(userId: string, orgId: string, allowedRoles: OrgRole[]): boolean {
    const row = this.db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?')
      .get(orgId, userId) as { role: OrgRole } | undefined;
    if (!row) return false;
    return allowedRoles.includes(row.role);
  }

  addTeamMember(teamId: string, userId: string): TeamMember {
    const joinedAt = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO team_members (team_id, user_id, joined_at)
      VALUES (?, ?, ?)
      ON CONFLICT(team_id, user_id) DO NOTHING
    `).run(teamId, userId, joinedAt);
    return { teamId, userId, joinedAt };
  }

  findTeamMembers(teamId: string): TeamMember[] {
    return this.db.prepare('SELECT * FROM team_members WHERE team_id = ?').all(teamId) as TeamMember[];
  }
}
