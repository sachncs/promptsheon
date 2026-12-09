import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '@promptsheon/shared';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'shared', 'db', 'migrations');

function loadMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.up.sql'))
    .map((file) => ({
      version: parseInt(file.split('_')[0] ?? '', 10),
      name: file,
      up: readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'),
    }))
    .filter((migration) => migration.version !== 0)
    .sort((a, b) => a.version - b.version);
}

/** Opens an in-memory SQLite database with every migration applied. Caller closes it. */
export function buildTestDb(): Database.Database {
  const db = new Database(':memory:');
  applyMigrations(db, loadMigrations());
  return db;
}
