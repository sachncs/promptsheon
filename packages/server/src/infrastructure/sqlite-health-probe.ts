import type Database from 'better-sqlite3';
import { schemaVersion } from '@promptsheon/shared';
import type { HealthProbe } from '../application/health-service.js';

/**
 * SQLite implementation of the health and readiness probe boundary.
 *
 * Probes arrive every few seconds and better-sqlite3 blocks the event loop while it works, so no
 * call here scans the database: the one `PRAGMA quick_check` per boot runs in `runMigrations`,
 * which refuses to start the server when it fails. Each readiness call costs one indexed read of
 * `_migrations`.
 */
export class SqliteHealthProbe implements HealthProbe {
  private readonly expectedSchemaVersion: number;

  /**
   * @param db the server's connection, already migrated and checked by `runMigrations`
   * @param expectedSchemaVersion the schema version this process serves, as `runMigrations`
   *   reported it; defaults to the database's version when the probe is constructed
   */
  constructor(private readonly db: Database.Database, expectedSchemaVersion: number = schemaVersion(db)) {
    this.expectedSchemaVersion = expectedSchemaVersion;
  }

  /** True when the database answers a trivial query. */
  ping(): boolean {
    const row: unknown = this.db.prepare('SELECT 1 AS ok').get();
    return typeof row === 'object' && row !== null && 'ok' in row && row.ok === 1;
  }

  /** The schema version this process serves. */
  servedSchemaVersion(): number {
    return this.expectedSchemaVersion;
  }

  /** The highest migration version applied to the database; 0 when none is. */
  schemaVersion(): number {
    return schemaVersion(this.db);
  }

  /**
   * Readiness, under the name `HealthProbe` gives it: true while the schema is still the version
   * this process serves. It does not run `PRAGMA quick_check`; see the class comment.
   */
  quickCheck(): boolean {
    return this.schemaVersion() === this.expectedSchemaVersion;
  }
}
