#!/usr/bin/env node
/**
 * Audit-chain replicator daemon.
 *
 * Reads the primary's audit_entries stream (rows newer than the
 * replica's last_rowid), builds frames, and ships them via the
 * configured target. Designed to run on the primary host (or
 * any host with read access to the primary's SQLite file).
 *
 * Run:
 *   PROMPTSHEON_PRIMARY_DB=./promptsheon.db \
 *   PROMPTSHEON_REPLICA_TARGET=file:/var/lib/promptsheon/replica.db \
 *     pnpm --filter @promptsheon/server db:replicate
 *
 * For HTTP targets (the replica server runs with PROMPTSHEON_AUDIT_REPLICA=true
 * and the same ingest token):
 *   PROMPTSHEON_REPLICA_TARGET=https://replica.example.com \
 *   PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN=<token> \
 *     pnpm --filter @promptsheon/server db:replicate
 *
 * The daemon polls every PROMPTSHEON_REPLICA_INTERVAL_MS (default
 * 500) and exits after PROMPTSHEON_REPLICA_ONESHOT=1 ships a
 * single batch — useful for tests. A file target is migrated first,
 * waiting up to PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS (default 120000,
 * 0 to 3600000, as for the server) for another process's write lock.
 */
import Database from 'better-sqlite3';
import { envInt, migrationLockTimeoutFromEnv } from '../config/env.js';
import { openReplicationTarget } from './open-target.js';
import type { AuditFrame, ReplicationTarget } from './targets.js';

/** How often the daemon polls the primary for new audit entries unless `PROMPTSHEON_REPLICA_INTERVAL_MS` says otherwise. */
const DEFAULT_POLL_INTERVAL_MS = 500;

interface AuditRow {
  id: string;
  user_id: string;
  action: string;
  resource: string;
  details: string;
  timestamp: string;
  previous_hash: string;
  entry_hash: string;
  timestamp_str: string;
  resource_kind: string;
  resource_id: string;
  organization_id: string | null;
  rowid: number;
}

function envString(key: string, fallback = ''): string {
  return process.env[key] || fallback;
}

async function main(): Promise<void> {
  const dbPath = envString('PROMPTSHEON_PRIMARY_DB', './promptsheon.db');
  const targetSpec = envString('PROMPTSHEON_REPLICA_TARGET', '');
  const ingestToken = envString('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN', '');
  const intervalMs = envInt('PROMPTSHEON_REPLICA_INTERVAL_MS', DEFAULT_POLL_INTERVAL_MS);
  if (intervalMs < 1) throw new Error('PROMPTSHEON_REPLICA_INTERVAL_MS must be a positive integer');
  // Read before opening anything, so a bad value stops the daemon before it touches a database.
  const lockTimeoutMs = migrationLockTimeoutFromEnv();
  const oneshot = process.env['PROMPTSHEON_REPLICA_ONESHOT'] === '1';

  if (!targetSpec) {
    console.error('PROMPTSHEON_REPLICA_TARGET is required (file:/path or https://replica-host)');
    process.exit(2);
  }

  const primary = new Database(dbPath, { readonly: true });
  primary.pragma('foreign_keys = ON');

  const target: ReplicationTarget = await openReplicationTarget(targetSpec, {
    ingestToken,
    lockTimeoutMs,
    production: process.env['NODE_ENV'] === 'production',
  });
  let cursor = await target.lastRowid();

  console.log(`[replicate] primary=${dbPath} target=${targetSpec} starting at rowid=${cursor}`);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const rows = primary
      .prepare(
        `SELECT id, user_id, action, resource, details, timestamp, previous_hash,
                entry_hash, timestamp_str, resource_kind, resource_id, organization_id, rowid
         FROM audit_entries
         WHERE rowid > ?
         ORDER BY rowid ASC
         LIMIT 500`,
      )
      .all(cursor) as AuditRow[];

    if (rows.length === 0) {
      if (oneshot) break;
      await new Promise((r) => setTimeout(r, intervalMs));
      continue;
    }

    for (const row of rows) {
      const frame: AuditFrame = {
        rowid: row.rowid,
        previousHash: row.previous_hash,
        entry: {
          id: row.id,
          userId: row.user_id,
          action: row.action,
          resource: row.resource,
          details: row.details,
          timestamp: row.timestamp_str,
          entryHash: row.entry_hash,
          resourceKind: row.resource_kind,
          resourceId: row.resource_id,
          ...(row.organization_id === null ? {} : { organizationId: row.organization_id }),
        },
      };
      await target.ship(frame);
      cursor = row.rowid;
    }
    if (oneshot) break;
  }

  await target.close();
  primary.close();
  console.log(`[replicate] done; final cursor=${cursor}`);
}

main().catch((err) => {
  console.error('[replicate] failed', err);
  process.exit(1);
});