import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { AuditChain, computeHash } from '../src/audit/chain.js';

const MIGRATIONS = loadMigrationsFromDirectory(fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url)));
/** The migration that gives each audit entry the organization it happened in. */
const AUDIT_ORGANIZATION_MIGRATION = 126;

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  return db;
}

/** Two organizations and a user homed in A who is also a member of B. */
function seedTenants(db: Database.Database): void {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)')
    .run('org-a', 'A', 'a', now, now, 'org-b', 'B', 'b', now, now);
  db.prepare('INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('u-multi', 'org-a', 'multi@a.test', 'Multi', 'admin', now, now);
  db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
    .run('org-a', 'u-multi', 'admin', now, 'org-b', 'u-multi', 'admin', now);
}

const ENTRY = { userId: 'u-multi', action: 'release.sign', resource: 'release', details: '{}', resourceKind: 'release', resourceId: 'rel-1' };

describe('audit entries belong to the organization the action happened in', () => {
  let db: Database.Database;
  let chain: AuditChain;

  beforeEach(() => {
    db = openDb();
    applyMigrations(db, MIGRATIONS);
    seedTenants(db);
    chain = new AuditChain(db);
  });

  afterEach(() => db.close());

  it('files a multi-organization member\'s action under the organization it was made in, not their home', () => {
    const entry = chain.append({ ...ENTRY, organizationId: 'org-b' });

    expect(chain.entriesForOrganization('org-b').map((e) => e.id)).toEqual([entry.id]);
    expect(chain.entriesForOrganization('org-a')).toEqual([]);
    expect(chain.pageForOrganization('org-b', { limit: 10 }).entries.map((e) => e.id)).toEqual([entry.id]);
    expect(chain.pageForOrganization('org-a', { limit: 10 }).entries).toEqual([]);
    expect(chain.headForOrganization('org-b')).toBe(entry.entryHash);
    expect(chain.headForOrganization('org-a')).toBe('');
    expect(chain.verify()).toEqual({ valid: true });
  });

  it('files an entry that names no organization under the actor\'s home organization', () => {
    const entry = chain.append(ENTRY);

    expect(chain.entriesForOrganization('org-a').map((e) => e.id)).toEqual([entry.id]);
    expect(chain.entriesForOrganization('org-b')).toEqual([]);
  });

  it('keeps the organization a replicated frame carries', () => {
    const primary = openDb();
    applyMigrations(primary, MIGRATIONS);
    seedTenants(primary);
    const appended = new AuditChain(primary).append({ ...ENTRY, organizationId: 'org-b' });
    primary.close();

    chain.ingest({
      rowid: 1,
      previousHash: '',
      entry: { ...appended, timestamp: appended.timestampStr, organizationId: 'org-b' },
    });

    expect(chain.entriesForOrganization('org-b').map((e) => e.id)).toEqual([appended.id]);
    expect(chain.verify()).toEqual({ valid: true });
  });
});

describe(`migration ${AUDIT_ORGANIZATION_MIGRATION} backfills the organization of existing audit entries`, () => {
  it('takes the organization an entry\'s details name, else the actor\'s home, and keeps the chain valid', () => {
    const db = openDb();
    applyMigrations(db, MIGRATIONS.filter((migration) => migration.version < AUDIT_ORGANIZATION_MIGRATION));
    seedTenants(db);
    // Entries as the chain wrote them before the column existed.
    let previousHash = '';
    const appendLegacy = (id: string, details: string): void => {
      const entryHash = computeHash(JSON.stringify({ userId: ENTRY.userId, action: ENTRY.action, resource: ENTRY.resource, details, previousHash }), false);
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO audit_entries (id, user_id, action, resource, details, timestamp, previous_hash, entry_hash, timestamp_str, resource_kind, resource_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, ENTRY.userId, ENTRY.action, ENTRY.resource, details, now, previousHash, entryHash, now, ENTRY.resourceKind, ENTRY.resourceId);
      previousHash = entryHash;
    };
    const named = { id: 'e-named' };
    const unnamed = { id: 'e-unnamed' };
    const unknownOrg = { id: 'e-unknown-org' };
    appendLegacy(named.id, JSON.stringify({ organizationId: 'org-b' }));
    appendLegacy(unnamed.id, 'free text, not JSON');
    appendLegacy(unknownOrg.id, JSON.stringify({ organizationId: 'org-gone' }));

    applyMigrations(db, MIGRATIONS);
    const after = new AuditChain(db);

    expect(after.entriesForOrganization('org-b').map((e) => e.id)).toEqual([named.id]);
    expect(after.entriesForOrganization('org-a').map((e) => e.id)).toEqual([unnamed.id, unknownOrg.id]);
    expect(after.verify()).toEqual({ valid: true });
    expect(() => db.prepare("UPDATE audit_entries SET action = 'x'").run()).toThrow(/append-only/);
    db.close();
  });
});
