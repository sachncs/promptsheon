import type Database from 'better-sqlite3';

/** One page of results with the total number of matching rows. */
export interface Paginated<T> {
  items: T[];
  total: number;
}

/**
 * Convert a snake_case row from SQLite into a camelCase object.
 * Every repo in this project uses camelCase TypeScript interfaces,
 * but better-sqlite3 returns the raw column names. Without this
 * mapper, callers of `findById` got rows where `timeoutSec` was
 * undefined and `createdAt` was undefined (they live as
 * `timeout_sec` and `created_at` in the row). Several `update`
 * methods silently sent undefined into NOT NULL columns, which
 * was the latent source of bugs the previous audit flagged as
 * R5/R6.
 */
export function camelize<T extends Record<string, unknown>>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const camel = k.includes('_')
      ? k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
      : k;
    out[camel] = v;
  }
  return out as T;
}
