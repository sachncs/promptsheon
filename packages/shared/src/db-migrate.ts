import type Database from 'better-sqlite3';

/** A migration already applied to a database. */
export interface MigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

/** A migration's version, name and `up` SQL. */
export interface MigrationSql {
  version: number;
  name: string;
  up: string;
}

/** Raised when a migration cannot be applied or the recorded migrations cannot be trusted. */
export class MigrationError extends Error {
  /**
   * @param version the migration the failure concerns, when there is one
   * @param detail what went wrong
   */
  constructor(readonly version: number | undefined, detail: string) {
    super(version === undefined ? detail : `migration ${version}: ${detail}`);
    this.name = 'MigrationError';
  }
}

/**
 * Matches a migration that turns foreign key enforcement off, which it does to rebuild a table
 * (the twelve-step procedure at https://sqlite.org/lang_altertable.html#otheralter).
 */
const DISABLES_FOREIGN_KEYS = /^\s*PRAGMA\s+foreign_keys\s*=\s*(?:off|0|false|no)\s*;/im;

/** Most foreign key violations named in a {@link MigrationError}. */
const MAX_REPORTED_VIOLATIONS = 5;

/** One row of `PRAGMA foreign_key_check`. */
interface ForeignKeyViolation {
  table: string;
  rowid: number | null;
  parent: string;
  fkid: number;
}

function recordMigration(db: Database.Database, migration: MigrationSql): void {
  db.prepare('INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)')
    .run(migration.version, migration.name, new Date().toISOString());
}

function describeViolations(violations: ForeignKeyViolation[]): string {
  const named = violations.slice(0, MAX_REPORTED_VIOLATIONS)
    .map((v) => `${v.table} rowid ${v.rowid ?? '?'} -> ${v.parent}`)
    .join(', ');
  const more = violations.length - MAX_REPORTED_VIOLATIONS;
  return more > 0 ? `${named} and ${more} more` : named;
}

/**
 * Runs a table-rebuilding migration with foreign keys off. SQLite ignores `PRAGMA foreign_keys`
 * inside a transaction, so the switch happens here, around the transaction; left on, dropping the
 * old table would cascade-delete every row that references it. The migration rolls back if it
 * leaves any foreign key violation behind, and the caller's setting is restored either way.
 */
function applyWithoutForeignKeys(db: Database.Database, migration: MigrationSql): void {
  const previous = db.pragma('foreign_keys', { simple: true }) as number;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(migration.up);
      const violations = db.pragma('foreign_key_check') as ForeignKeyViolation[];
      if (violations.length > 0) {
        throw new MigrationError(migration.version, `foreign key violations: ${describeViolations(violations)}`);
      }
      recordMigration(db, migration);
    })();
  } finally {
    db.pragma(`foreign_keys = ${previous === 1 ? 'ON' : 'OFF'}`);
  }
}

/**
 * Apply a batch of SQL migrations to the database in version order.
 * Each migration is applied in a transaction with its _migrations row.
 * Already-applied migrations (by version) are skipped.
 *
 * A migration that runs `PRAGMA foreign_keys = OFF` is applied with enforcement switched off
 * outside its transaction, then checked with `PRAGMA foreign_key_check` before it commits; the
 * connection's previous setting is restored afterwards.
 *
 * @param db better-sqlite3 database connection
 * @param migrations list of migration SQL with version numbers
 * @throws MigrationError when a foreign-key-disabling migration leaves violations behind
 */
export function applyMigrations(
  db: Database.Database,
  migrations: MigrationSql[],
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const applied = new Set<number>(
    (db.prepare('SELECT version FROM _migrations').all() as Array<{ version: number }>).map(
      (r) => r.version,
    ),
  );

  const sorted = [...migrations].sort((a, b) => a.version - b.version);

  for (const migration of sorted) {
    if (applied.has(migration.version)) continue;
    if (DISABLES_FOREIGN_KEYS.test(migration.up)) {
      applyWithoutForeignKeys(db, migration);
      continue;
    }
    db.transaction(() => {
      db.exec(migration.up);
      recordMigration(db, migration);
    })();
  }
}

/** Lists the migrations recorded as applied, oldest first. */
export function appliedMigrations(db: Database.Database): MigrationRecord[] {
  const rows = db.prepare('SELECT version, name, applied_at FROM _migrations ORDER BY version')
    .all() as Array<{ version: number; name: string; applied_at: string }>;
  return rows.map((r) => ({
    version: r.version,
    name: r.name,
    appliedAt: r.applied_at,
  }));
}