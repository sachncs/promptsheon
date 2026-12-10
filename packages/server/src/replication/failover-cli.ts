#!/usr/bin/env node
/**
 * Failover check: verifies that cutting the audit chain over from
 * the primary to a replica is safe. It opens both databases
 * read-only and does not modify either; the operator performs the
 * cut-over (stop the primary, point PROMPTSHEON_DB_PATH at the
 * replica, restart) only after it passes.
 *
 * Why a CLI instead of an API call? A failover is the kind of
 * change you want to happen from a serial console with deliberate
 * confirmation, not from a misclicked dashboard button.
 *
 * Run:
 *   PROMPTSHEON_FAILOVER_FROM=primary.db \
 *   PROMPTSHEON_FAILOVER_TO=replica.db \
 *     pnpm --filter @promptsheon/server db:failover
 *
 * The check fails (exit 3) if the replica's chain-state rowid is
 * ahead of the primary's, or behind it at all unless
 * PROMPTSHEON_FAILOVER_FORCE=1 accepts losing the entries written
 * since the replica's last row. PROMPTSHEON_FAILOVER_MAX_LAG
 * (default 10) only selects which abort message is printed.
 */
import Database from 'better-sqlite3';

function envString(key: string, fallback = ''): string {
  return process.env[key] || fallback;
}

function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function chainRowid(db: Database.Database): number {
  const row = db
    .prepare('SELECT last_rowid AS rowid FROM audit_chain_state WHERE id = 0')
    .get() as { rowid: number } | undefined;
  return row?.rowid ?? -1;
}

function main(): void {
  const primaryPath = envString('PROMPTSHEON_FAILOVER_FROM', '');
  const replicaPath = envString('PROMPTSHEON_FAILOVER_TO', '');
  const maxLag = envInt('PROMPTSHEON_FAILOVER_MAX_LAG', 10);
  const force = process.env['PROMPTSHEON_FAILOVER_FORCE'] === '1';

  if (!primaryPath || !replicaPath) {
    console.error('PROMPTSHEON_FAILOVER_FROM and PROMPTSHEON_FAILOVER_TO required');
    process.exit(2);
  }

  const primary = new Database(primaryPath, { readonly: true });
  const replica = new Database(replicaPath, { readonly: true });
  const primaryRowid = chainRowid(primary);
  const replicaRowid = chainRowid(replica);
  const lag = primaryRowid - replicaRowid;
  primary.close();
  replica.close();

  console.log(`[failover] primary=${primaryPath} rowid=${primaryRowid}`);
  console.log(`[failover] replica=${replicaPath} rowid=${replicaRowid}`);
  console.log(`[failover] lag=${lag} (threshold=${maxLag})`);

  if (lag < 0) {
    console.error(`[failover] ABORT: replica is AHEAD of the primary (lag=${lag}). Refusing to switch.`);
    process.exit(3);
  }
  if (lag > maxLag && !force) {
    console.error(
      `[failover] ABORT: replica is too far behind (lag=${lag}). ` +
        `Re-run with PROMPTSHEON_FAILOVER_FORCE=1 if you accept the risk.`,
    );
    process.exit(3);
  }

  if (lag > 0 && !force) {
    console.error(
      `[failover] ABORT: replica is behind (lag=${lag}). ` +
        `Set PROMPTSHEON_FAILOVER_FORCE=1 to cut over anyway — ` +
        `any writes on the primary since rowid=${replicaRowid + 1} will be lost.`,
    );
    process.exit(3);
  }

  console.log('[failover] verification passed. Stop the primary, point PROMPTSHEON_DB_PATH at the replica, restart.');
  console.log('[failover] Neither database was modified.');
}

main();