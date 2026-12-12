import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { z } from 'zod';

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

/** What {@link applyMigrations} did to a database. */
export interface MigrationReport {
  /** Highest applied migration version afterwards; 0 when none is applied. */
  schemaVersion: number;
  /** Versions applied by this call, oldest first. */
  applied: number[];
  /**
   * Versions applied before checksums were recorded, whose checksum was taken from the current
   * file on trust. Callers should log them.
   */
  backfilledChecksums: number[];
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

/** Name of an `up` migration file: a three-digit version, a snake_case description. */
const MIGRATION_FILE_NAME = /^(\d{3})_[a-z0-9_]+\.up\.sql$/;

/** Suffix that marks a file as an `up` migration; other files in the directory are ignored. */
const UP_MIGRATION_SUFFIX = '.up.sql';

/**
 * Matches a migration that turns foreign key enforcement off, which it does to rebuild a table
 * (the twelve-step procedure at https://sqlite.org/lang_altertable.html#otheralter).
 */
const DISABLES_FOREIGN_KEYS = /^\s*PRAGMA\s+foreign_keys\s*=\s*(?:off|0|false|no)\s*;/im;

/** Most foreign key violations named in a {@link MigrationError}. */
const MAX_REPORTED_VIOLATIONS = 5;

/** One row of `PRAGMA foreign_key_check`; `rowid` is null for WITHOUT ROWID tables. */
const foreignKeyViolationSchema = z.object({
  table: z.string(),
  rowid: z.number().nullable(),
  parent: z.string(),
  fkid: z.number(),
});
type ForeignKeyViolation = z.infer<typeof foreignKeyViolationSchema>;

/** A row of `_migrations`; `checksum` is null for rows written before checksums existed. */
const appliedRowSchema = z.object({
  version: z.number().int().positive(),
  checksum: z.string().nullable(),
});
type AppliedRow = z.infer<typeof appliedRowSchema>;

/** A row of `pragma_table_info`, reduced to the column name. */
const columnNameSchema = z.object({ name: z.string() });

/** The result of `MAX(version)` over `_migrations`. */
const schemaVersionRowSchema = z.object({ version: z.number().int().nonnegative() });

/** A row of `_migrations` as {@link appliedMigrations} lists it. */
const migrationRecordRowSchema = z.object({
  version: z.number().int().positive(),
  name: z.string(),
  applied_at: z.string(),
});

/** `PRAGMA foreign_keys`: 1 when enforcement is on, 0 when off. */
const foreignKeysSettingSchema = z.union([z.literal(0), z.literal(1)]);

/**
 * Parses a value read from SQLite, which enforces column types only loosely.
 *
 * @throws MigrationError naming `source` when `value` does not match `schema`
 */
function parseRow<T>(schema: z.ZodType<T>, value: unknown, source: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new MigrationError(undefined, `${source} has an unreadable row: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** {@link parseRow} for every row of a query. */
function parseRows<T>(schema: z.ZodType<T>, rows: unknown, source: string): T[] {
  return parseRow(z.array(schema), rows, source);
}

/** The validated difference between the migration files and a database. */
interface MigrationPlan {
  pending: MigrationSql[];
  backfill: MigrationSql[];
}

/**
 * Reads every `NNN_description.up.sql` file in a directory, oldest first. Other files (such as
 * `000_down.sql`) are ignored. Version numbers need not be contiguous: a number that was never
 * used is not a gap.
 *
 * @throws MigrationError when an `.up.sql` file is misnamed, numbered 0, or shares its version
 */
export function loadMigrationsFromDirectory(directory: string): MigrationSql[] {
  const byVersion = new Map<number, MigrationSql>();
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith(UP_MIGRATION_SUFFIX)) continue;
    const match = MIGRATION_FILE_NAME.exec(name);
    if (!match?.[1]) {
      throw new MigrationError(undefined, `migration file ${name} is not named NNN_description.up.sql`);
    }
    const version = Number.parseInt(match[1], 10);
    if (version === 0) throw new MigrationError(version, `${name}: versions start at 1`);
    const existing = byVersion.get(version);
    if (existing) throw new MigrationError(version, `${name} and ${existing.name} share a version`);
    byVersion.set(version, { version, name, up: readFileSync(join(directory, name), 'utf-8') });
  }
  return [...byVersion.values()].sort((a, b) => a.version - b.version);
}

/**
 * SHA-256 of a migration's SQL as read. Line endings are part of the hash, so a checkout that
 * converts them changes it.
 */
function checksumOf(migration: MigrationSql): string {
  return createHash('sha256').update(migration.up, 'utf8').digest('hex');
}

function hasMigrationsTable(db: Database.Database): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'").get() !== undefined;
}

function hasChecksumColumn(db: Database.Database): boolean {
  const columns = parseRows(
    columnNameSchema,
    db.prepare("SELECT name FROM pragma_table_info('_migrations')").all(),
    'pragma_table_info(_migrations)',
  );
  return columns.some((column) => column.name === 'checksum');
}

function readAppliedRows(db: Database.Database): AppliedRow[] {
  if (!hasMigrationsTable(db)) return [];
  const checksum = hasChecksumColumn(db) ? 'checksum' : 'NULL AS checksum';
  const rows = db.prepare(`SELECT version, ${checksum} FROM _migrations ORDER BY version`).all();
  return parseRows(appliedRowSchema, rows, '_migrations');
}

/**
 * Compares the migration files with what the database records and refuses anything that cannot
 * be reconciled safely: a schema newer than these files, an applied migration whose file is
 * missing or changed, or a pending migration older than one already applied.
 */
function planMigrations(db: Database.Database, migrations: MigrationSql[]): MigrationPlan {
  const files = new Map<number, MigrationSql>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new MigrationError(migration.version, `${migration.name}: versions must be positive integers`);
    }
    if (files.has(migration.version)) throw new MigrationError(migration.version, 'listed more than once');
    files.set(migration.version, migration);
  }

  const applied = readAppliedRows(db);
  const newestFile = Math.max(0, ...files.keys());
  const newestApplied = Math.max(0, ...applied.map((row) => row.version));
  if (newestApplied > newestFile) {
    throw new MigrationError(
      undefined,
      `database schema v${newestApplied} is newer than this build (v${newestFile}); refusing to start`,
    );
  }

  const backfill: MigrationSql[] = [];
  for (const row of applied) {
    const file = files.get(row.version);
    if (!file) throw new MigrationError(row.version, 'is recorded as applied but has no migration file');
    if (row.checksum === null) backfill.push(file);
    else if (row.checksum !== checksumOf(file)) {
      throw new MigrationError(row.version, `${file.name} changed after it was applied (checksum mismatch)`);
    }
  }

  const appliedVersions = new Set(applied.map((row) => row.version));
  const pending = [...files.values()]
    .filter((migration) => !appliedVersions.has(migration.version))
    .sort((a, b) => a.version - b.version);
  const outOfOrder = pending.find((migration) => migration.version < newestApplied);
  if (outOfOrder) {
    throw new MigrationError(
      outOfOrder.version,
      `is pending but migration ${newestApplied} is already applied; refusing to apply out of order`,
    );
  }
  return { pending, backfill };
}

/**
 * Lists the migrations that {@link applyMigrations} would apply, oldest first, without changing
 * the database.
 *
 * @throws MigrationError under the same conditions as {@link applyMigrations}
 */
export function pendingMigrations(db: Database.Database, migrations: MigrationSql[]): MigrationSql[] {
  return planMigrations(db, migrations).pending;
}

function ensureMigrationsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      checksum TEXT
    )
  `);
  // Databases created before checksums were recorded lack the column.
  if (!hasChecksumColumn(db)) db.exec('ALTER TABLE _migrations ADD COLUMN checksum TEXT');
}

function recordMigration(db: Database.Database, migration: MigrationSql): void {
  db.prepare('INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)')
    .run(migration.version, migration.name, new Date().toISOString(), checksumOf(migration));
}

function describeViolations(violations: ForeignKeyViolation[]): string {
  const named = violations.slice(0, MAX_REPORTED_VIOLATIONS)
    .map((v) => `${v.table} rowid ${v.rowid ?? '?'} -> ${v.parent}`)
    .join(', ');
  const more = violations.length - MAX_REPORTED_VIOLATIONS;
  return more > 0 ? `${named} and ${more} more` : named;
}

/**
 * Runs `work` in a `BEGIN EXCLUSIVE` transaction: no other connection can write until it commits,
 * and another migrator's own `BEGIN EXCLUSIVE` waits for it (up to that connection's busy
 * timeout). Everything `work` reads is read under the lock, so it cannot act on a plan another
 * process has since carried out.
 */
function exclusively<T>(db: Database.Database, work: () => T): T {
  return db.transaction(work).exclusive();
}

/**
 * Records the checksums missing from `backfill` and applies pending migrations in order, in the
 * caller's transaction, up to the first that turns foreign keys off; that one is returned for the
 * caller to apply outside this transaction, since SQLite ignores `PRAGMA foreign_keys` inside one.
 */
function applyUntilForeignKeysOff(db: Database.Database, plan: MigrationPlan, applied: number[]): MigrationSql | undefined {
  const setChecksum = db.prepare('UPDATE _migrations SET checksum = ? WHERE version = ?');
  for (const migration of plan.backfill) setChecksum.run(checksumOf(migration), migration.version);
  for (const migration of plan.pending) {
    if (DISABLES_FOREIGN_KEYS.test(migration.up)) return migration;
    db.exec(migration.up);
    recordMigration(db, migration);
    applied.push(migration.version);
  }
  return undefined;
}

/**
 * Runs a table-rebuilding migration with foreign keys off, if it is still the next one pending
 * once the lock is held: another process may have applied it since the caller planned. SQLite
 * ignores `PRAGMA foreign_keys` inside a transaction, so the switch happens here, around the
 * transaction; left on, dropping the old table would cascade-delete every row that references it.
 * The migration rolls back if it leaves any foreign key violation behind, and the caller's setting
 * is restored either way.
 *
 * @returns whether this call applied it
 */
function applyWithoutForeignKeys(db: Database.Database, migrations: MigrationSql[], migration: MigrationSql): boolean {
  const setting = db.pragma('foreign_keys', { simple: true });
  const previous = parseRow(foreignKeysSettingSchema, setting, 'PRAGMA foreign_keys');
  db.pragma('foreign_keys = OFF');
  try {
    return exclusively(db, () => {
      if (planMigrations(db, migrations).pending[0]?.version !== migration.version) return false;
      db.exec(migration.up);
      const check = db.pragma('foreign_key_check');
      const violations = parseRows(foreignKeyViolationSchema, check, 'PRAGMA foreign_key_check');
      if (violations.length > 0) {
        throw new MigrationError(migration.version, `foreign key violations: ${describeViolations(violations)}`);
      }
      recordMigration(db, migration);
      return true;
    });
  } finally {
    db.pragma(`foreign_keys = ${previous === 1 ? 'ON' : 'OFF'}`);
  }
}

/**
 * Apply a batch of SQL migrations to the database in version order.
 * Each applied migration is recorded in _migrations with the SHA-256 of its SQL.
 * Already-applied migrations (by version) are skipped.
 *
 * The run holds the database's write lock (`BEGIN EXCLUSIVE`) from before it reads what is
 * applied until it commits, so two processes migrating one database at once are serialised: the
 * second waits for the first, up to its connection's busy timeout, then finds nothing pending.
 * Give the connection a busy timeout long enough to outlast another process's migration; a
 * second migrator that runs out of it fails with `SQLITE_BUSY`, leaving the batch it waited for
 * unapplied and any batch it committed earlier in the same call applied. Readers are
 * not blocked (WAL mode lets them read the last committed state).
 *
 * The pending migrations up to the first that turns foreign keys off commit together, so a
 * failure among them leaves none of them applied. A migration that runs `PRAGMA foreign_keys =
 * OFF` is applied in its own exclusive transaction, with enforcement switched off outside it,
 * then checked with `PRAGMA foreign_key_check` before it commits; the connection's previous
 * setting is restored afterwards. The check covers the whole database, not only the tables the
 * migration touched, so orphaned rows left by earlier bugs anywhere in the database also abort
 * it; delete or repair them, then start again. Between these transactions the lock is released
 * for a moment; each transaction plans again under the lock, so another migrator that takes the
 * lock in between is not undone or repeated.
 *
 * Before anything is applied the recorded migrations are checked against `migrations`: every
 * applied version must still have a file with an unchanged checksum, the database must not be
 * newer than the newest file, and no pending migration may be older than an applied one. Version
 * numbers that were never used are not gaps. Rows recorded before checksums existed get the
 * checksum of the current file and are listed in the report.
 *
 * @param db better-sqlite3 database connection, not inside a transaction
 * @param migrations list of migration SQL with version numbers
 * @returns the resulting schema version and what this call changed
 * @throws MigrationError when the recorded migrations cannot be reconciled with `migrations` or
 *   `_migrations` holds a row it cannot read, or when a foreign-key-disabling migration finds any
 *   foreign key violation in the database
 * @throws SqliteError `SQLITE_BUSY` when another connection holds the write lock past the busy
 *   timeout; nothing has been changed by this call's unfinished transaction
 */
export function applyMigrations(
  db: Database.Database,
  migrations: MigrationSql[],
): MigrationReport {
  const applied: number[] = [];
  let backfilledChecksums: number[] | undefined;
  for (;;) {
    const next = exclusively(db, () => {
      const plan = planMigrations(db, migrations);
      backfilledChecksums ??= plan.backfill.map((migration) => migration.version);
      ensureMigrationsTable(db);
      return applyUntilForeignKeysOff(db, plan, applied);
    });
    if (next === undefined) break;
    if (applyWithoutForeignKeys(db, migrations, next)) applied.push(next.version);
  }

  return {
    schemaVersion: schemaVersion(db),
    applied,
    backfilledChecksums: backfilledChecksums ?? [],
  };
}

/**
 * The highest migration version recorded in `_migrations`, or 0 when the table is missing or
 * empty. Reads one indexed row, so it is cheap enough for readiness probes.
 *
 * @throws MigrationError when `_migrations` holds a version that is not an integer
 */
export function schemaVersion(db: Database.Database): number {
  if (!hasMigrationsTable(db)) return 0;
  return parseRow(
    schemaVersionRowSchema,
    db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM _migrations').get(),
    '_migrations',
  ).version;
}

/**
 * Lists the migrations recorded as applied, oldest first.
 *
 * @throws MigrationError when `_migrations` holds a row it cannot read
 */
export function appliedMigrations(db: Database.Database): MigrationRecord[] {
  const rows = parseRows(
    migrationRecordRowSchema,
    db.prepare('SELECT version, name, applied_at FROM _migrations ORDER BY version').all(),
    '_migrations',
  );
  return rows.map((r) => ({
    version: r.version,
    name: r.name,
    appliedAt: r.applied_at,
  }));
}
