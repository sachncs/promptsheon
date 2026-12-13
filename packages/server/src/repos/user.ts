import type { User, UserRole } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  created_at: string;
  updated_at: string;
}

/**
 * UserRepo — minimal CRUD over the `users` table. Users are top-level
 * identities that can hold org memberships via `org_members`.
 */
export class UserRepo {
  constructor(private db: Database.Database) {}

  /** Every user, oldest first; users created in the same millisecond keep insertion order, so "the first admin" is stable. */
  list(): User[] {
    const rows = this.db
      .prepare('SELECT * FROM users ORDER BY created_at ASC, rowid ASC')
      .all() as UserRow[];
    return rows.map(this.toUser);
  }

  listForOrg(organizationId: string): User[] {
    const rows = this.db
      .prepare(
        `SELECT u.* FROM users u
         LEFT JOIN org_members m ON m.user_id = u.id AND m.org_id = ?
         WHERE u.org_id = ? OR m.org_id = ? ORDER BY u.created_at ASC`,
      )
      .all(organizationId, organizationId, organizationId) as UserRow[];
    return rows.map(this.toUser);
  }

  findById(id: string): User | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(id) as UserRow | undefined;
    return row ? this.toUser(row) : null;
  }

  /**
   * The user with this address (case ignored) who belongs to the organization, homed there or
   * holding a membership, or null. An address is unique only within an organization
   * (migration 129), so a user of another tenant with the same address is never returned.
   */
  findByEmailInOrg(email: string, organizationId: string): User | null {
    const row = this.db
      .prepare(
        `SELECT u.* FROM users u
         LEFT JOIN org_members m ON m.user_id = u.id AND m.org_id = ?
         WHERE lower(u.email) = lower(?) AND (u.org_id = ? OR m.org_id = ?)
         ORDER BY u.created_at ASC, u.rowid ASC LIMIT 1`,
      )
      .get(organizationId, email, organizationId, organizationId) as UserRow | undefined;
    return row ? this.toUser(row) : null;
  }

  /**
   * Whether the install has been onboarded: some user or membership has held the admin role.
   * The fact is latched by migration 128's triggers and can never be unset, so demoting or
   * removing every admin later does not reopen onboarding.
   */
  isInstallOnboarded(): boolean {
    return this.db.prepare('SELECT 1 AS onboarded FROM install_onboarding WHERE id = 0').get() !== undefined;
  }

  findByIdInOrg(id: string, organizationId: string): User | null {
    const row = this.db
      .prepare(
        `SELECT u.* FROM users u
         LEFT JOIN org_members m ON m.user_id = u.id AND m.org_id = ?
         WHERE u.id = ? AND (u.org_id = ? OR m.org_id = ?)`,
      )
      .get(organizationId, id, organizationId, organizationId) as UserRow | undefined;
    return row ? this.toUser(row) : null;
  }

  create(data: { email: string; name: string; role?: UserRole }): User {
    const id = randomUUID();
    const now = new Date().toISOString();
    const role = data.role ?? 'reader';
    this.db
      .prepare(
        'INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, data.email, data.name, role, now, now);
    return { id, email: data.email, name: data.name, role, createdAt: now, updatedAt: now };
  }

  createInOrg(data: { email: string; name: string; role?: UserRole }, organizationId: string): User {
    const id = randomUUID();
    const now = new Date().toISOString();
    const role = data.role ?? 'reader';
    this.db
      .prepare('INSERT INTO users (id, email, name, role, org_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, data.email, data.name, role, organizationId, now, now);
    return { id, email: data.email, name: data.name, role, createdAt: now, updatedAt: now };
  }

  /**
   * Creates a user homed in the organization unless one with this address (case ignored) already
   * belongs to it. Another tenant's user with the same address neither blocks nor is touched by
   * this, so the outcome says nothing about other organizations.
   *
   * @returns the new user, or null when the address is already taken in the organization
   */
  createInOrgIfAddressFree(data: { email: string; name: string; role?: UserRole }, organizationId: string): User | null {
    if (this.findByEmailInOrg(data.email, organizationId)) return null;
    try {
      return this.createInOrg(data, organizationId);
    } catch (error) {
      // A concurrent writer took the address between the check and the insert.
      if (error instanceof Error && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') return null;
      throw error;
    }
  }

  updateRole(id: string, role: UserRole): User | null {
    const existing = this.findById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?')
      .run(role, now, id);
    return { ...existing, role, updatedAt: now };
  }

  /**
   * The organization the user was created in (`users.org_id`), which owns their global role, or
   * null when there is no such user.
   */
  homeOrganizationOf(id: string): string | null {
    const row = this.db.prepare('SELECT org_id FROM users WHERE id = ?').get(id) as { org_id: string } | undefined;
    return row?.org_id ?? null;
  }

  /**
   * Sets the global role of a user whose home organization is `organizationId`. A user who only
   * holds a membership there keeps their global role, since it belongs to their home organization;
   * their role here is the membership role. Refuses to demote the last user homed there whose
   * global role is admin: the platform's operator organization and the development principal are
   * found through that role. The check and the write run in one immediate transaction (a
   * savepoint inside a caller's).
   *
   * @returns the updated user, null when no such user is homed there, or `'last-admin'` when refused
   */
  updateRoleInOrg(id: string, organizationId: string, role: UserRole): User | null | 'last-admin' {
    return this.db.transaction((): User | null | 'last-admin' => {
      const row = this.db.prepare('SELECT * FROM users WHERE id = ? AND org_id = ?')
        .get(id, organizationId) as UserRow | undefined;
      if (!row) return null;
      const existing = this.toUser(row);
      if (existing.role === 'admin' && role !== 'admin' && !this.hasOtherHomeAdmin(id, organizationId)) return 'last-admin';
      const now = new Date().toISOString();
      this.db.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(role, now, id);
      return { ...existing, role, updatedAt: now };
    }).immediate();
  }

  private hasOtherHomeAdmin(id: string, organizationId: string): boolean {
    return this.db
      .prepare("SELECT 1 AS present FROM users WHERE org_id = ? AND role = 'admin' AND id <> ? LIMIT 1")
      .get(organizationId, id) !== undefined;
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return result.changes > 0;
  }

  private toUser = (row: UserRow): User => ({
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as UserRole,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}
