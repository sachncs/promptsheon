import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH_ENV } from '../../../playwright.shared';

/**
 * Direct access to the SQLite database the e2e API serves, for the states
 * only another process can put a real server in: a second connection holding
 * the write lock, or a server that died mid-run leaving its rows behind.
 * Specs use it to act as that other process, never to read what the
 * console shows; the console's answers still come from the real API.
 */

/** How long this connection waits for the server's own write to finish before taking the lock. */
const LOCK_WAIT_MS = 5_000;

function e2eDatabasePath(): string {
  const path = process.env[DB_PATH_ENV];
  if (!path) throw new Error(`${DB_PATH_ENV} is not set; run the spec through playwright.config.ts`);
  // Opening a missing path would create an empty database, so a lock or an
  // update would act on a file the server never reads and the spec would fail
  // far from the cause.
  if (!existsSync(path)) throw new Error(`${DB_PATH_ENV} names ${path}, which does not exist; the e2e API has not created its database`);
  return path;
}

/** Opens a connection to the e2e database; the caller closes it. */
export function openE2eDatabase(): DatabaseSync {
  const db = new DatabaseSync(e2eDatabasePath());
  db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
  return db;
}

/** A write lock another connection holds on the e2e database until {@link release}. */
export interface WriteLock {
  /** Ends the lock's transaction, writing nothing, and closes its connection. Safe to call twice. */
  release(): void;
}

/**
 * Takes the database's write lock from a second connection, as another
 * server or an operator tool writing a long transaction would. Reads still
 * succeed (the database is in WAL mode); every write the API attempts waits
 * out its busy timeout and is refused with 503 `DATABASE_BUSY`.
 */
export function holdWriteLock(): WriteLock {
  const db = openE2eDatabase();
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    db.close();
    throw new Error('could not take the e2e database write lock', { cause: err });
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      db.exec('ROLLBACK');
      db.close();
    },
  };
}

/**
 * Leaves an ended eval run as a server killed mid-run leaves it: still
 * running, with a heartbeat that stopped long ago. The API's own reconcile
 * sweep then ends it as interrupted, as it would after a crash.
 */
export function leaveEvalRunAsIfItsServerDied(runId: string): void {
  const db = openE2eDatabase();
  try {
    const changed = db.prepare(`UPDATE eval_runs SET status = 'running', finished_at = NULL, error = NULL, heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(runId).changes;
    if (changed !== 1) throw new Error(`eval run ${runId} not found`);
  } finally {
    db.close();
  }
}

/**
 * Issues an API key for an existing member, as an operator's provisioning tool
 * would: the API mints a key only for the caller, so a second person in a
 * journey (an approver reviewing an admin's change) has no other way to sign
 * in. `role` is the key's ceiling; the member's organization role still
 * bounds what they may do. Returns the plaintext key.
 */
export function issueMemberApiKey(userId: string, organizationId: string, role: 'admin' | 'editor' | 'reader'): string {
  const key = `pk_${randomBytes(24).toString('hex')}`;
  const db = openE2eDatabase();
  try {
    db.prepare(
      `INSERT INTO api_keys (id, user_id, organization_id, name, key_hash, key_prefix, role, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(randomUUID(), userId, organizationId, 'e2e member key', createHash('sha256').update(key).digest('hex'), key.slice(0, 12), role, new Date().toISOString());
  } finally {
    db.close();
  }
  return key;
}

/**
 * Makes an existing user a member of an organization, as an operator's
 * provisioning tool would: the API adds members only to the caller's own
 * organization, so a journey that needs an organization of its own (one no
 * other spec has filled) has no other way to staff it.
 */
export function admitToOrganization(userId: string, organizationId: string, role: 'admin' | 'editor' | 'reader'): void {
  const db = openE2eDatabase();
  try {
    db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(organizationId, userId, role, new Date().toISOString());
  } finally {
    db.close();
  }
}
