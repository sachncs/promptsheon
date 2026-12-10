import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { applyMigrations, loadMigrationsFromDirectory, type MigrationReport } from '@promptsheon/shared';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'shared', 'db', 'migrations');

/**
 * Applies every pending migration in order and records it with its checksum. Safe to run on every
 * boot; already applied migrations are skipped.
 *
 * @returns the schema version reached and what changed; callers should log backfilled checksums
 * @throws MigrationError when the database is newer than this build, an applied migration's file
 *   is missing or changed, or a pending migration is older than an applied one
 */
export async function runMigrations(db: Database.Database): Promise<MigrationReport> {
  return applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
}
