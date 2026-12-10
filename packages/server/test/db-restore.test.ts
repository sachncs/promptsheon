import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backupDatabase, restoreDatabase, verifyDatabaseIntegrity } from '../src/db/backup.js';

describe('database restore', () => {
  const temporaryDirectories: string[] = [];

  afterEach(() => {
    for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
    temporaryDirectories.length = 0;
  });

  function temporaryDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'promptsheon-db-restore-'));
    temporaryDirectories.push(directory);
    return directory;
  }

  it("discards the destination's stale WAL on restore", async () => {
    const directory = temporaryDirectory();
    const backupPath = join(directory, 'backup.sqlite');
    const destinationPath = join(directory, 'database.sqlite');

    const source = new Database(join(directory, 'source.sqlite'));
    source.exec('CREATE TABLE state (value TEXT NOT NULL)');
    source.prepare('INSERT INTO state (value) VALUES (?)').run('known-good');
    await backupDatabase(source, backupPath);
    source.close();

    // Simulate a crashed server: un-checkpointed frames left behind in the destination's WAL.
    const destination = new Database(destinationPath);
    destination.pragma('journal_mode = WAL');
    destination.pragma('wal_autocheckpoint = 0');
    destination.exec('CREATE TABLE state (value TEXT NOT NULL)');
    destination.prepare('INSERT INTO state (value) VALUES (?)').run('stale');
    copyFileSync(`${destinationPath}-wal`, join(directory, 'crash-wal'));
    copyFileSync(`${destinationPath}-shm`, join(directory, 'crash-shm'));
    destination.close();
    copyFileSync(join(directory, 'crash-wal'), `${destinationPath}-wal`);
    copyFileSync(join(directory, 'crash-shm'), `${destinationPath}-shm`);

    await restoreDatabase(backupPath, destinationPath);

    expect(existsSync(`${destinationPath}-wal`)).toBe(false);
    expect(existsSync(`${destinationPath}-shm`)).toBe(false);
    const restored = new Database(destinationPath);
    expect(restored.prepare('SELECT value FROM state').all()).toEqual([{ value: 'known-good' }]);
    restored.close();
    expect(verifyDatabaseIntegrity(destinationPath)).toEqual({ valid: true, result: 'ok' });
  });

  it('restores to a path that never had a database', async () => {
    const directory = temporaryDirectory();
    const backupPath = join(directory, 'backup.sqlite');
    const source = new Database(join(directory, 'source.sqlite'));
    source.exec('CREATE TABLE state (value TEXT NOT NULL)');
    await backupDatabase(source, backupPath);
    source.close();

    const destinationPath = join(directory, 'fresh', 'database.sqlite');
    await restoreDatabase(backupPath, destinationPath);
    expect(verifyDatabaseIntegrity(destinationPath)).toEqual({ valid: true, result: 'ok' });
  });
});
