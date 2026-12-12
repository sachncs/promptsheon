import type Database from 'better-sqlite3';

/** Outcome of comparing one day's ledger total with the provider's bill. */
export type ReconciliationStatus = 'matched' | 'mismatch';

/** One reconciled UTC day. */
export interface CostReconciliation {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  provider: string;
  providerUsd: number;
  ledgerUsd: number;
  /**
   * The part of `ledgerUsd` booked as the reservations of cut-off calls,
   * whose real cost the provider never reported: the bill may be lower than
   * the ledger by up to this much and still match.
   */
  ledgerEstimatedUsd: number;
  status: ReconciliationStatus;
  providerRefreshedAt: string | null;
  checkedAt: string;
}

interface Row {
  day: string;
  provider: string;
  provider_usd: number;
  ledger_usd: number;
  ledger_estimated_usd: number;
  status: ReconciliationStatus;
  provider_refreshed_at: string | null;
  checked_at: string;
}

/** Install-wide record of reconciled days; never exposed per organization, since it sums every tenant's spend. */
export class CostReconciliationRepo {
  constructor(private readonly db: Database.Database) {}

  has(day: string): boolean {
    return this.db.prepare('SELECT 1 AS found FROM cost_reconciliations WHERE day = ?').get(day) !== undefined;
  }

  record(entry: CostReconciliation): void {
    this.db.prepare(`INSERT INTO cost_reconciliations (day, provider, provider_usd, ledger_usd, ledger_estimated_usd, status, provider_refreshed_at, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.day, entry.provider, entry.providerUsd, entry.ledgerUsd, entry.ledgerEstimatedUsd, entry.status, entry.providerRefreshedAt, entry.checkedAt);
  }

  /** The most recent reconciled days, newest first. */
  list(limit: number): CostReconciliation[] {
    const rows = this.db.prepare('SELECT * FROM cost_reconciliations ORDER BY day DESC LIMIT ?').all(limit) as Row[];
    return rows.map((row) => ({
      day: row.day,
      provider: row.provider,
      providerUsd: row.provider_usd,
      ledgerUsd: row.ledger_usd,
      ledgerEstimatedUsd: row.ledger_estimated_usd,
      status: row.status,
      providerRefreshedAt: row.provider_refreshed_at,
      checkedAt: row.checked_at,
    }));
  }
}
