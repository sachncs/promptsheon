import Database from 'better-sqlite3';
import { vi } from 'vitest';

/**
 * Makes the next run of a statement whose SQL contains `fragment` fail as
 * SQLite does when another connection holds the write lock past the busy
 * timeout. A real lock cannot fall between a change and its audit entry once
 * they share a transaction, so the refusal is raised where the lock would
 * be met: at that statement. Undo it with `vi.restoreAllMocks()`.
 */
export function lockStatementOnce(db: Database.Database, fragment: string): void {
  const prepare = db.prepare.bind(db);
  let armed = true;
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!armed || !sql.includes(fragment)) return statement;
    armed = false;
    return new Proxy(statement, {
      get(target, property, receiver) {
        if (property === 'run') return () => { throw new Database.SqliteError('database is locked', 'SQLITE_BUSY'); };
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
}

/** How many audit entries record `action`. */
export function auditActions(db: Database.Database, action: string): number {
  return (db.prepare('SELECT count(*) AS count FROM audit_entries WHERE action = ?').get(action) as { count: number }).count;
}
