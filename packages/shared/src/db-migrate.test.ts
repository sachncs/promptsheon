import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  applyMigrations,
  loadMigrationsFromDirectory,
  MigrationError,
  pendingMigrations,
  schemaVersion,
  type MigrationSql,
} from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const NOW = '2026-01-01T00:00:00Z';

function loadMigrations(): MigrationSql[] {
  return loadMigrationsFromDirectory(MIGRATIONS_DIR);
}

function synthetic(version: number, sql = `CREATE TABLE t${version} (id INTEGER);`): MigrationSql {
  return { version, name: `${String(version).padStart(3, '0')}_t${version}.up.sql`, up: sql };
}

function migrationsBefore(version: number): MigrationSql[] {
  return loadMigrations().filter((m) => m.version < version);
}

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
}

function appliedVersions(db: Database.Database): number[] {
  return (db.prepare('SELECT version FROM _migrations ORDER BY version').all() as Array<{ version: number }>)
    .map((row) => row.version);
}

describe('applyMigrations with foreign-key-disabling migrations', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => db.close());

  it('keeps the child rows of tables that migrations rebuild', () => {
    applyMigrations(db, migrationsBefore(34));
    db.exec(`
      INSERT INTO users (id, email, name, created_at, updated_at) VALUES ('user-1', 'u@example.com', 'U', '${NOW}', '${NOW}');
      INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('ws-1', 'W', '${NOW}', '${NOW}');
      INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('project-1', 'ws-1', 'P', '${NOW}', '${NOW}');
      INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES ('cap-1', 'project-1', 'C', '${NOW}', '${NOW}');
      INSERT INTO releases (id, capability_id, capability_version, environment, created_at) VALUES ('release-1', 'cap-1', 1, 'dev', '${NOW}');
      INSERT INTO approvals (release_id, updated_at) VALUES ('release-1', '${NOW}');
      INSERT INTO schedules (id, workspace_id, release_id, kind, next_fire_at, created_at) VALUES ('schedule-1', 'ws-1', 'release-1', 'cron', '${NOW}', '${NOW}');
      INSERT INTO datasets (id, capability_id, name, created_at, updated_at) VALUES ('dataset-1', 'cap-1', 'D', '${NOW}', '${NOW}');
      INSERT INTO eval_runs (id, release_id, dataset_id, scorer, started_at) VALUES ('run-1', 'release-1', 'dataset-1', 'exact', '${NOW}');
    `);

    applyMigrations(db, migrationsBefore(44));
    db.exec(`
      INSERT INTO manifest_dag (id, capability_id, version, manifest_hash, manifest_json, created_at) VALUES ('manifest-1', 'cap-1', 1, 'hash-1', '{}', '${NOW}');
      INSERT INTO manifest_nodes (id, manifest_id, node_id) VALUES ('node-1', 'manifest-1', 'n1');
      INSERT INTO manifest_edges (id, manifest_id, from_node, to_node) VALUES ('edge-1', 'manifest-1', 'n1', 'n1');
      INSERT INTO manifest_approvals (id, manifest_id, user_id, vote, created_at) VALUES ('vote-1', 'manifest-1', 'user-1', 'approve', '${NOW}');
    `);

    applyMigrations(db, migrationsBefore(47));
    db.exec(`
      INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'O', 'o', '${NOW}', '${NOW}');
      INSERT INTO teams (id, org_id, name, created_at) VALUES ('team-1', 'org-1', 'T', '${NOW}');
      INSERT INTO team_members (team_id, user_id, joined_at) VALUES ('team-1', 'user-1', '${NOW}');
    `);

    applyMigrations(db, loadMigrations());

    // manifest_nodes and manifest_edges are seeded above but dropped by 079.
    for (const table of ['releases', 'approvals', 'schedules', 'eval_runs', 'manifest_dag', 'manifest_approvals',
      'teams', 'team_members']) {
      expect({ table, rows: count(db, table) }).toEqual({ table, rows: 1 });
    }
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('rolls back a migration that leaves orphaned rows and restores foreign key enforcement', () => {
    const base: MigrationSql = {
      version: 1,
      name: '001_base.up.sql',
      up: `CREATE TABLE parent (id TEXT PRIMARY KEY);
        CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parent(id));
        INSERT INTO parent VALUES ('p');
        INSERT INTO child VALUES ('c', 'p');`,
    };
    const orphaning: MigrationSql = {
      version: 2,
      name: '002_orphan.up.sql',
      up: `PRAGMA foreign_keys = OFF;
        DROP TABLE parent;
        CREATE TABLE parent (id TEXT PRIMARY KEY);
        PRAGMA foreign_keys = ON;`,
    };

    expect(() => applyMigrations(db, [base, orphaning])).toThrow(/migration 2.*foreign key violations.*child/);

    expect(appliedVersions(db)).toEqual([1]);
    expect(count(db, 'child')).toBe(1);
    expect(count(db, 'parent')).toBe(1);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('leaves foreign key enforcement off when the caller opened the database with it off', () => {
    db.pragma('foreign_keys = OFF');

    applyMigrations(db, loadMigrations());

    expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
  });
});

describe('loadMigrationsFromDirectory', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  function directoryWith(files: Record<string, string>): string {
    const directory = mkdtempSync(join(tmpdir(), 'promptsheon-migrations-'));
    directories.push(directory);
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(directory, name), sql);
    return directory;
  }

  it('loads up migrations in version order and ignores other files', () => {
    const directory = directoryWith({
      '002_second.up.sql': 'SELECT 2;',
      '000_down.sql': '',
      '001_first.up.sql': 'SELECT 1;',
      'README.md': '',
    });

    expect(loadMigrationsFromDirectory(directory)).toEqual([
      { version: 1, name: '001_first.up.sql', up: 'SELECT 1;' },
      { version: 2, name: '002_second.up.sql', up: 'SELECT 2;' },
    ]);
  });

  it('accepts a version number that was never used', () => {
    const versions = loadMigrations().map((m) => m.version);

    expect(versions).not.toContain(23);
    expect(versions).toContain(22);
    expect(versions).toContain(24);
  });

  it('rejects a malformed migration file name', () => {
    const directory = directoryWith({ '01-first.up.sql': 'SELECT 1;' });

    expect(() => loadMigrationsFromDirectory(directory)).toThrow(MigrationError);
    expect(() => loadMigrationsFromDirectory(directory)).toThrow(/01-first\.up\.sql/);
  });

  it('rejects two files with the same version', () => {
    const directory = directoryWith({ '001_first.up.sql': 'SELECT 1;', '001_again.up.sql': 'SELECT 1;' });

    expect(() => loadMigrationsFromDirectory(directory)).toThrow(/migration 1: 001_first\.up\.sql and 001_again\.up\.sql share a version/);
  });

  it('rejects version zero', () => {
    const directory = directoryWith({ '000_base.up.sql': 'SELECT 1;' });

    expect(() => loadMigrationsFromDirectory(directory)).toThrow(/migration 0/);
  });
});

describe('applyMigrations bookkeeping', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
  });

  afterEach(() => db.close());

  function checksums(): Array<{ version: number; checksum: string | null }> {
    return db.prepare('SELECT version, checksum FROM _migrations ORDER BY version').all() as Array<{ version: number; checksum: string | null }>;
  }

  it('records a checksum per migration and reports what it applied', () => {
    const report = applyMigrations(db, [synthetic(1), synthetic(2)]);

    expect(report).toEqual({ schemaVersion: 2, applied: [1, 2], backfilledChecksums: [] });
    expect(checksums().map((row) => row.checksum)).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.stringMatching(/^[0-9a-f]{64}$/),
    ]);
  });

  it('is a no-op the second time', () => {
    applyMigrations(db, loadMigrations());

    const report = applyMigrations(db, loadMigrations());

    expect(report.applied).toEqual([]);
    expect(report.schemaVersion).toBe(Math.max(...loadMigrations().map((m) => m.version)));
  });

  it('accepts a version number that was never used', () => {
    expect(applyMigrations(db, [synthetic(1), synthetic(3)]).schemaVersion).toBe(3);
  });

  it('refuses a database whose schema is newer than this build', () => {
    applyMigrations(db, [synthetic(1), synthetic(2)]);

    expect(() => applyMigrations(db, [synthetic(1)])).toThrow(/schema v2 is newer than this build \(v1\)/);
  });

  it('refuses an applied migration whose file has changed', () => {
    applyMigrations(db, [synthetic(1)]);

    expect(() => applyMigrations(db, [synthetic(1, 'CREATE TABLE t1 (id TEXT);')]))
      .toThrow(/migration 1: .*changed after it was applied/);
  });

  it('refuses an applied migration whose file is missing', () => {
    applyMigrations(db, [synthetic(1), synthetic(2), synthetic(3)]);

    expect(() => applyMigrations(db, [synthetic(1), synthetic(3)])).toThrow(/migration 2: .*no migration file/);
  });

  it('refuses a pending migration older than the newest applied one', () => {
    applyMigrations(db, [synthetic(1), synthetic(3)]);

    expect(() => applyMigrations(db, [synthetic(1), synthetic(2), synthetic(3)]))
      .toThrow(/migration 2: .*migration 3 is already applied/);
    expect(appliedVersions(db)).toEqual([1, 3]);
  });

  it('backfills checksums recorded before checksums existed', () => {
    db.exec(`CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    db.exec('CREATE TABLE t1 (id INTEGER)');
    db.prepare('INSERT INTO _migrations (version, name, applied_at) VALUES (1, ?, ?)').run('001_t1.up.sql', NOW);

    const report = applyMigrations(db, [synthetic(1), synthetic(2)]);

    expect(report).toEqual({ schemaVersion: 2, applied: [2], backfilledChecksums: [1] });
    expect(checksums().every((row) => row.checksum !== null)).toBe(true);
    expect(applyMigrations(db, [synthetic(1), synthetic(2)]).backfilledChecksums).toEqual([]);
  });

  it('refuses a _migrations table whose rows it cannot read', () => {
    db.exec('CREATE TABLE _migrations (version, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    db.prepare("INSERT INTO _migrations (version, name, applied_at) VALUES ('one', ?, ?)").run('001_t1.up.sql', NOW);

    expect(() => applyMigrations(db, [synthetic(1)])).toThrow(/_migrations has an unreadable row/);
    expect(() => schemaVersion(db)).toThrow(/_migrations has an unreadable row/);
  });

  it('lists pending migrations without changing the database', () => {
    expect(pendingMigrations(db, [synthetic(1)]).map((m) => m.version)).toEqual([1]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = '_migrations'").get()).toBeUndefined();

    applyMigrations(db, [synthetic(1)]);

    expect(pendingMigrations(db, [synthetic(1), synthetic(2)]).map((m) => m.version)).toEqual([2]);
  });
});

describe('schemaVersion', () => {
  it('is 0 before any migration and the newest applied version afterwards', () => {
    const db = new Database(':memory:');
    expect(schemaVersion(db)).toBe(0);

    applyMigrations(db, [synthetic(1), synthetic(4)]);

    expect(schemaVersion(db)).toBe(4);
    db.close();
  });
});

describe('shipped migrations', () => {
  /**
   * Rebuilds that predate this rule and are recorded, with their checksums, in
   * deployed databases, so they cannot change. 068 rebuilds evidence_records,
   * which no table references, so foreign keys left on could not cascade.
   */
  const GRANDFATHERED_REBUILDS = new Set(['068_evidence_polymorphic_execution.up.sql']);

  it('turn foreign keys off in every migration that rebuilds a table', () => {
    const offenders = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.up.sql') && !GRANDFATHERED_REBUILDS.has(name))
      .filter((name) => {
        const sql = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
        return /\bRENAME\s+TO\b/i.test(sql) && !/^\s*PRAGMA\s+foreign_keys\s*=\s*(?:off|0|false|no)\s*;/im.test(sql);
      });
    // A rebuild with foreign keys on lets DROP TABLE cascade into, or fail on, rows that
    // reference the table; with them off, applyMigrations runs foreign_key_check after.
    expect(offenders).toEqual([]);
  });

  it('keeps the grandfathered rebuilds unreferenced', () => {
    const referencing = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.up.sql'))
      .filter((name) => /REFERENCES\s+evidence_records\b/i.test(readFileSync(join(MIGRATIONS_DIR, name), 'utf8')));
    expect(referencing).toEqual([]);
  });
});
