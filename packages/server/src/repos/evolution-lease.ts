import type Database from 'better-sqlite3';

/**
 * Expiring leases that admit one evolution run per key across every
 * process sharing the database. A lease whose holder stopped renewing it
 * expires and can be taken by another process.
 */
export class EvolutionLeaseRepo {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  /** Takes `key` for `owner` for `ttlMs` unless another owner holds an unexpired lease on it. */
  tryAcquire(key: string, owner: string, ttlMs: number): boolean {
    const now = this.now();
    return this.db.prepare(`
      INSERT INTO evolution_leases (lease_key, owner, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(lease_key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
      WHERE evolution_leases.expires_at <= ?
    `).run(key, owner, now + ttlMs, now).changes === 1;
  }

  /** Extends `owner`'s lease on `key`; false when it no longer holds it. */
  renew(key: string, owner: string, ttlMs: number): boolean {
    return this.db.prepare('UPDATE evolution_leases SET expires_at = ? WHERE lease_key = ? AND owner = ?')
      .run(this.now() + ttlMs, key, owner).changes === 1;
  }

  /** Gives up `owner`'s lease on `key`, if it still holds it. */
  release(key: string, owner: string): void {
    this.db.prepare('DELETE FROM evolution_leases WHERE lease_key = ? AND owner = ?').run(key, owner);
  }
}
