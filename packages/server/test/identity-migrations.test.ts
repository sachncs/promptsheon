import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { UserRepo } from '../src/repos/user.js';
import { MembershipRepo } from '../src/repos/org.js';

const MIGRATIONS = loadMigrationsFromDirectory(fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url)));
const ONBOARDING_VERSION = 128;
const EMAIL_SCOPE_VERSION = 129;

/** A database migrated up to, but not including, `version`. */
function migratedBefore(version: number): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, MIGRATIONS.filter((migration) => migration.version < version));
  return db;
}

function migrateRest(db: Database.Database): void {
  applyMigrations(db, MIGRATIONS);
}

const onboarded = (db: Database.Database): boolean => new UserRepo(db).isInstallOnboarded();

describe('migration 128: onboarding is a persisted one-way flag', () => {
  let db: Database.Database | undefined;
  afterEach(() => db?.close());

  it('leaves a fresh install, which has only the seeded system user, not onboarded', () => {
    db = migratedBefore(ONBOARDING_VERSION);
    migrateRest(db);
    expect(db.prepare('SELECT COUNT(*) AS count FROM users').get()).toEqual({ count: 1 });
    expect(onboarded(db)).toBe(false);
  });

  it('backfills an install that already has an admin', () => {
    db = migratedBefore(ONBOARDING_VERSION);
    db.prepare("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES ('u-admin', 'a@x.test', 'A', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    migrateRest(db);
    expect(onboarded(db)).toBe(true);
  });

  it('backfills an install whose sole admin already demoted themselves, through the organization onboarding made', () => {
    db = migratedBefore(ONBOARDING_VERSION);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'One', 'one', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-1', 'org-1', 'a@x.test', 'A', 'reader', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    migrateRest(db);
    expect(onboarded(db)).toBe(true);
  });

  it('latches when the first admin appears and stays set after every admin is demoted or removed', () => {
    db = migratedBefore(Number.POSITIVE_INFINITY);
    const users = new UserRepo(db);
    const memberships = new MembershipRepo(db);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'One', 'one', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    const reader = users.createInOrg({ email: 'r@x.test', name: 'R' }, 'org-1');
    expect(onboarded(db)).toBe(false);

    const admin = users.createInOrg({ email: 'a@x.test', name: 'A', role: 'admin' }, 'org-1');
    memberships.addOrgMember('org-1', admin.id, 'admin');
    expect(onboarded(db)).toBe(true);

    users.updateRole(admin.id, 'reader');
    memberships.removeOrgMember('org-1', admin.id);
    expect(users.list().some((user) => user.role === 'admin')).toBe(false);
    expect(onboarded(db)).toBe(true);
    expect(() => db?.prepare('DELETE FROM install_onboarding').run()).toThrow(/one-way/);
    expect(() => db?.prepare("UPDATE install_onboarding SET onboarded_at = ''").run()).toThrow(/one-way/);
    expect(reader.role).toBe('reader');
  });

  it('latches on a membership or a role change that makes the first admin', () => {
    db = migratedBefore(Number.POSITIVE_INFINITY);
    const users = new UserRepo(db);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'One', 'one', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    const member = users.createInOrg({ email: 'm@x.test', name: 'M' }, 'org-1');
    new MembershipRepo(db).addOrgMember('org-1', member.id, 'editor');
    expect(onboarded(db)).toBe(false);
    new MembershipRepo(db).addOrgMember('org-1', member.id, 'admin');
    expect(onboarded(db)).toBe(true);
  });
});

describe('migration 129: an address is unique per organization', () => {
  let db: Database.Database | undefined;
  afterEach(() => db?.close());

  it('keeps every user, its rowid order and every reference to it', () => {
    db = migratedBefore(EMAIL_SCOPE_VERSION);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'One', 'one', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    const insert = db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES (?, 'org-1', ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
    insert.run('u-b', 'b@x.test', 'B', 'admin');
    insert.run('u-a', 'a@x.test', 'A', 'admin');
    db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES ('org-1', 'u-b', 'admin', CURRENT_TIMESTAMP)").run();
    const before = db.prepare('SELECT rowid, * FROM users ORDER BY rowid').all();

    migrateRest(db);

    expect(db.prepare('SELECT rowid, * FROM users ORDER BY rowid').all()).toEqual(before);
    // Same created_at: the first admin is still the first inserted.
    expect(new UserRepo(db).list().find((user) => user.role === 'admin')?.id).toBe('u-b');
    expect(db.prepare("SELECT role FROM org_members WHERE user_id = 'u-b'").get()).toEqual({ role: 'admin' });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(() => db?.prepare("DELETE FROM users WHERE id = 'u-b'").run()).not.toThrow();
    expect(db.prepare("SELECT COUNT(*) AS count FROM org_members WHERE user_id = 'u-b'").get()).toEqual({ count: 0 });
  });

  it('accepts one address in two organizations and refuses it twice in one', () => {
    db = migratedBefore(Number.POSITIVE_INFINITY);
    const users = new UserRepo(db);
    users.createInOrg({ email: 'same@x.test', name: 'One' }, 'org-1');
    expect(() => users.createInOrg({ email: 'same@x.test', name: 'Two' }, 'org-2')).not.toThrow();
    expect(() => users.createInOrg({ email: 'same@x.test', name: 'Again' }, 'org-1')).toThrow(/UNIQUE/);
    expect(users.createInOrgIfAddressFree({ email: 'same@x.test', name: 'Again' }, 'org-1')).toBeNull();
  });

  it('recreates the onboarding triggers on the rebuilt table', () => {
    db = migratedBefore(Number.POSITIVE_INFINITY);
    const users = new UserRepo(db);
    users.createInOrg({ email: 'a@x.test', name: 'A', role: 'admin' }, 'org-1');
    expect(onboarded(db)).toBe(true);
  });
});
