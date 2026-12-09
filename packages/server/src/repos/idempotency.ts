import type Database from 'better-sqlite3';
import { SQL_NOW } from './sql-time.js';

/** A stored response replayed when a request repeats its idempotency key before it expires. */
export interface IdempotencyRecord {
  key: string;
  expiresAt: string;
  statusCode: number;
  headers: string;
  body: Buffer;
}

/** SQLite repository for the `idempotency_cache` table, using prepared statements. */
export class IdempotencyRepo {
  constructor(private db: Database.Database) {}

  get(key: string): IdempotencyRecord | null {
    return this.db.prepare(`SELECT * FROM idempotency_cache WHERE key = ? AND expires_at > ${SQL_NOW}`)
      .get(key) as IdempotencyRecord | null;
  }

  set(key: string, statusCode: number, headers: string, body: Buffer, expiresAt: string): boolean {
    this.db.prepare(`INSERT OR REPLACE INTO idempotency_cache (key, expires_at, status_code, headers, body, created_at) VALUES (?, ?, ?, ?, ?, ${SQL_NOW})`)
      .run(key, expiresAt, statusCode, headers, body);
    return true;
  }

  cleanup(): number {
    const result = this.db.prepare(`DELETE FROM idempotency_cache WHERE expires_at <= ${SQL_NOW}`).run();
    return result.changes;
  }
}
