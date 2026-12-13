import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrate.js';
import { FeatureFlagRepo } from '../src/repos/feature-flag.js';
import { IdempotencyRepo } from '../src/repos/idempotency.js';
import { RedteamRepo } from '../src/repos/redteam.js';
import { SQL_NOW } from '../src/repos/sql-time.js';
import { SigningKeyRepo, generateEd25519KeyPair } from '../src/repos/signing-key.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';

/** ISO-8601 UTC with milliseconds and a trailing Z. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Tables whose timestamps are covered by the audit hash chain and are not rewritten. */
const AUDIT_TABLES = new Set(['audit_entries', 'audit_archive']);

/** Columns of every table that hold timestamps: DATETIME-typed or named `*_at`. */
function timestampColumns(db: Database.Database): Array<{ table: string; column: string }> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const found: Array<{ table: string; column: string }> = [];
  for (const { name } of tables) {
    if (AUDIT_TABLES.has(name)) continue;
    const columns = db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string; type: string }>;
    for (const col of columns) {
      const isTimestamp = /DATETIME|TIMESTAMP/i.test(col.type)
        || (/_at$/.test(col.name) && /TEXT/i.test(col.type));
      if (isTimestamp) found.push({ table: name, column: col.name });
    }
  }
  return found;
}

describe('timestamp format', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = new Database(':memory:');
    await runMigrations(db);
  });

  afterEach(() => db.close());

  it('SQL_NOW evaluates to ISO-8601 UTC with milliseconds', () => {
    const row = db.prepare(`SELECT ${SQL_NOW} AS now`).get() as { now: string };
    expect(row.now).toMatch(ISO_UTC);
  });

  it('SigningKeyRepo.deactivateInOrg stamps an ISO deactivatedAt that is not before createdAt', () => {
    const repo = new SigningKeyRepo(db);
    const key = repo.create({
      organizationId: 'legacy',
      label: 'k',
      publicKeyPem: generateEd25519KeyPair().publicKeyPem,
      createdBy: 'api',
    });
    const deactivated = repo.deactivateInOrg(key.id, 'legacy');
    expect(deactivated?.deactivatedAt).toMatch(ISO_UTC);
    expect(deactivated!.deactivatedAt! >= key.createdAt).toBe(true);
  });

  it('every timestamp written by repositories, including column-default inserts, is ISO', () => {
    new FeatureFlagRepo(db).upsert({ name: 'flag-a', enabled: true });
    new FeatureFlagRepo(db).setEnabled('flag-a', false);
    new SystemConfigRepo(db).set('k-new', 'v');
    new SystemConfigRepo(db).set('k-new', 'v2');
    new IdempotencyRepo(db).set('idem', 200, '{}', Buffer.from('x'), new Date(Date.now() + 60_000).toISOString());
    const redteam = new RedteamRepo(db);
    const pack = redteam.insertPack({ name: 'p', description: null, category: 'jailbreak' });
    redteam.insertCase({
      packId: pack.id,
      label: 'c',
      prompt: 'p',
      expectedRefusalMatch: 'no',
      severity: 'high',
    });
    redteam.recordRun({ organizationId: 'org-1', packId: pack.id, resistance: 1, results: '[]' });
    const keys = new SigningKeyRepo(db);
    const key = keys.create({
      organizationId: 'legacy',
      label: 'k',
      publicKeyPem: generateEd25519KeyPair().publicKeyPem,
      createdBy: 'api',
    });
    keys.deactivateInOrg(key.id, 'legacy');

    let checked = 0;
    for (const { table, column } of timestampColumns(db)) {
      const rows = db
        .prepare(`SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`)
        .all() as Array<{ value: unknown }>;
      for (const { value } of rows) {
        expect(value, `${table}.${column}`).toMatch(ISO_UTC);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });
});
