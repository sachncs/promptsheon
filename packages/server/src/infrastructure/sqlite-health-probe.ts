import type Database from 'better-sqlite3';
import { schemaVersion } from '@promptsheon/shared';
import type { HealthProbe } from '../application/health-service.js';

/**
 * SQLite implementation of the health and readiness probe boundary.
 *
 * `PRAGMA quick_check` reads every page, so it runs once, when the probe is constructed at boot,
 * and its result is kept. Each readiness call afterwards costs one indexed read of `_migrations`;
 * probes arrive every few seconds and better-sqlite3 blocks the event loop while it works.
 */
export class SqliteHealthProbe implements HealthProbe {
  private readonly intactAtBoot: boolean;
  private readonly expectedSchemaVersion: number;

  /**
   * @param db the server's connection, already migrated
   * @param expectedSchemaVersion the schema version this process serves; defaults to the
   *   database's version when the probe is constructed
   */
  constructor(private readonly db: Database.Database, expectedSchemaVersion: number = schemaVersion(db)) {
    this.intactAtBoot = db.pragma('quick_check', { simple: true }) === 'ok';
    this.expectedSchemaVersion = expectedSchemaVersion;
  }

  /** True when the database answers a trivial query. */
  ping(): boolean {
    const result = this.db.prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
    return result?.ok === 1;
  }

  /** The highest migration version applied to the database; 0 when none is. */
  schemaVersion(): number {
    return schemaVersion(this.db);
  }

  /**
   * Readiness: the boot-time `quick_check` passed and the schema is still the version this
   * process serves. Does not rescan the database.
   */
  quickCheck(): boolean {
    return this.intactAtBoot && this.schemaVersion() === this.expectedSchemaVersion;
  }
}
