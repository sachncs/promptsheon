import type Database from 'better-sqlite3';
import type { CostLedger } from '../hardening/cost-caps.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows older than this can never affect a daily cap and are removed on write. */
const RETENTION_MS = 7 * DAY_MS;

interface SpendRow {
  total: number;
}

/**
 * SQLite-backed {@link CostLedger}. Spend is persisted so a process restart
 * cannot reset a rolling 24-hour cap.
 */
export class SqliteCostLedger implements CostLedger {
  private readonly insert: Database.Statement<[string, string, number, number]>;
  private readonly prune: Database.Statement<[number]>;
  private readonly sumOrg: Database.Statement<[string, number], SpendRow>;
  private readonly sumCapability: Database.Statement<[string, string, number], SpendRow>;

  /** @param now Clock in epoch milliseconds; injectable for deterministic tests. */
  constructor(db: Database.Database, private readonly now: () => number = Date.now) {
    this.insert = db.prepare('INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at) VALUES (?, ?, ?, ?)');
    this.prune = db.prepare('DELETE FROM cost_ledger WHERE recorded_at <= ?');
    this.sumOrg = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger WHERE org_id = ? AND recorded_at > ?');
    this.sumCapability = db.prepare(
      'SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger WHERE org_id = ? AND capability_id = ? AND recorded_at > ?',
    );
  }

  record(orgId: string, capabilityId: string, costUsd: number): void {
    if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error(`cost must be a finite non-negative number, got ${costUsd}`);
    const now = this.now();
    this.prune.run(now - RETENTION_MS);
    this.insert.run(orgId, capabilityId, costUsd, now);
  }

  todayUsed(orgId: string, capabilityId?: string): number {
    const since = this.now() - DAY_MS;
    const row = capabilityId === undefined
      ? this.sumOrg.get(orgId, since)
      : this.sumCapability.get(orgId, capabilityId, since);
    return row?.total ?? 0;
  }
}
