import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { verifyDatabaseIntegrity } from '../src/db/backup.js';
import { runMigrations } from '../src/db/migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');

describe('runMigrations', () => {
  const temporaryDirectories: string[] = [];
  const openDatabases: Database.Database[] = [];

  afterEach(() => {
    for (const db of openDatabases) db.close();
    openDatabases.length = 0;
    for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
    temporaryDirectories.length = 0;
  });

  function fileDatabase(): { db: Database.Database; directory: string } {
    const directory = mkdtempSync(join(tmpdir(), 'promptsheon-db-migrations-'));
    temporaryDirectories.push(directory);
    const db = new Database(join(directory, 'promptsheon.db'));
    openDatabases.push(db);
    return { db, directory };
  }

  function migrateAllButNewest(db: Database.Database): number {
    const migrations = loadMigrationsFromDirectory(MIGRATIONS_DIR);
    return applyMigrations(db, migrations.slice(0, -1)).schemaVersion;
  }

  it('backs the database up before applying pending migrations', async () => {
    const { db, directory } = fileDatabase();
    const previousVersion = migrateAllButNewest(db);
    const backupDirectory = join(directory, 'snapshots');

    const result = await runMigrations(db, { backupDirectory });

    const backups = readdirSync(backupDirectory);
    expect(backups).toEqual([expect.stringMatching(new RegExp(`^pre-migrate-v${previousVersion}-.+\\.sqlite$`))]);
    expect(result.backupPath).toBe(join(backupDirectory, backups[0] ?? ''));
    expect(result.applied).toHaveLength(1);
    expect(verifyDatabaseIntegrity(join(backupDirectory, backups[0] ?? ''))).toEqual({ valid: true, result: 'ok' });
    const backup = new Database(join(backupDirectory, backups[0] ?? ''), { readonly: true });
    expect(backup.prepare('SELECT MAX(version) AS v FROM _migrations').get()).toEqual({ v: previousVersion });
    backup.close();
  });

  it('defaults the backup directory to backups beside the database', async () => {
    const { db, directory } = fileDatabase();
    migrateAllButNewest(db);

    await runMigrations(db);

    expect(readdirSync(join(directory, 'backups'))).toHaveLength(1);
  });

  it('takes no backup when nothing is pending', async () => {
    const { db, directory } = fileDatabase();
    await runMigrations(db, { backupDirectory: join(directory, 'backups') });

    const result = await runMigrations(db, { backupDirectory: join(directory, 'backups') });

    expect(result.applied).toEqual([]);
    expect(result.backupPath).toBeNull();
    expect(existsSync(join(directory, 'backups'))).toBe(false);
  });

  it('takes no backup of a fresh or in-memory database', async () => {
    const { db, directory } = fileDatabase();
    expect((await runMigrations(db)).backupPath).toBeNull();
    expect(existsSync(join(directory, 'backups'))).toBe(false);

    const memory = new Database(':memory:');
    openDatabases.push(memory);
    migrateAllButNewest(memory);
    expect((await runMigrations(memory)).backupPath).toBeNull();
  });

  it('refuses to migrate when the backup cannot be written', async () => {
    const { db, directory } = fileDatabase();
    const previousVersion = migrateAllButNewest(db);
    const blocked = join(directory, 'promptsheon.db');

    await expect(runMigrations(db, { backupDirectory: join(blocked, 'backups') })).rejects.toThrow();

    expect(db.prepare('SELECT MAX(version) AS v FROM _migrations').get()).toEqual({ v: previousVersion });
  });

  it('refuses to start on a database that fails its quick check', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'promptsheon-db-migrations-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'promptsheon.db');
    const original = new Database(path);
    await runMigrations(original);
    original.exec('CREATE TABLE filler (body BLOB NOT NULL)');
    const insert = original.prepare('INSERT INTO filler (body) VALUES (randomblob(512))');
    for (let row = 0; row < 200; row += 1) insert.run();
    const pageSize = Number(original.pragma('page_size', { simple: true }));
    const pageCount = Number(original.pragma('page_count', { simple: true }));
    original.close();

    // Overwrite the last page, which belongs to the filler table, with garbage.
    const file = openSync(path, 'r+');
    writeSync(file, Buffer.alloc(pageSize, 0x5a), 0, pageSize, (pageCount - 1) * pageSize);
    closeSync(file);

    const corrupt = new Database(path);
    openDatabases.push(corrupt);
    await expect(runMigrations(corrupt)).rejects.toThrow(/quick_check/);
  });
});
