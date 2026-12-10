import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../src/db/index.js';
import { SqliteHealthProbe } from '../src/infrastructure/sqlite-health-probe.js';

describe('database health probe', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = new Database(':memory:');
    await runMigrations(db);
  });

  afterEach(() => db.close());

  it('answers readiness without scanning the database', () => {
    const probe = new SqliteHealthProbe(db);
    const prepare = vi.spyOn(db, 'prepare');
    const pragma = vi.spyOn(db, 'pragma');

    for (let probeCall = 0; probeCall < 3; probeCall += 1) expect(probe.quickCheck()).toBe(true);

    const statements = [...prepare.mock.calls, ...pragma.mock.calls].map(([sql]) => String(sql).toLowerCase());
    expect(statements.some((sql) => sql.includes('quick_check') || sql.includes('integrity_check'))).toBe(false);
  });

  it('reports the schema version', async () => {
    const { schemaVersion } = await runMigrations(db);

    expect(new SqliteHealthProbe(db).schemaVersion()).toBe(schemaVersion);
  });

  it('is not ready once the schema differs from the one it started with', () => {
    const probe = new SqliteHealthProbe(db);

    db.prepare("INSERT INTO _migrations (version, name, applied_at) VALUES (9999, '9999_future.up.sql', 'now')").run();

    expect(probe.quickCheck()).toBe(false);
  });

  it('is not ready on a database without migrations', () => {
    const empty = new Database(':memory:');

    expect(new SqliteHealthProbe(empty, 1).quickCheck()).toBe(false);
    empty.close();
  });
});
