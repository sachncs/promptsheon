import type { ProviderCost } from '../llm/anthropic-cost-report.js';
import type { WindowSpend } from '../repos/cost-ledger.js';
import type { CostReconciliation, CostReconciliationRepo } from '../repos/cost-reconciliation.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days back from today's UTC midnight to the day reconciled: the provider's figures settle within a day of the usage. */
const SETTLE_DAYS = 2;
/** Differences up to this many dollars are rounding, not a defect. */
const ABSOLUTE_TOLERANCE_USD = 0.01;
/** ...or up to this share of the provider's figure, whichever is larger. */
const RELATIVE_TOLERANCE = 0.01;

/** Dependencies of {@link CostReconciliationService}. */
export interface CostReconciliationDeps {
  report: { costBetween(from: Date, to: Date): Promise<ProviderCost> };
  ledger: { spendBetween(fromMs: number, toMs: number): WindowSpend };
  repo: Pick<CostReconciliationRepo, 'has' | 'record'>;
  log: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
  now?: () => number;
}

/**
 * Compares, once per UTC day, what the server booked in its cost ledger with
 * what Anthropic billed. A mismatch means a price in the server's table is
 * wrong, a call path spends without booking, or the key is used elsewhere;
 * each is logged as a warning and kept for the operator.
 *
 * Part of the ledger can be estimated: a call a cancel or time limit cut off
 * is booked at its reservation, an upper bound on what it can have been
 * billed. The bill matches when it lies between the ledger total less those
 * estimates and the ledger total, within tolerance, and every record keeps
 * the estimated share so an operator can tell it from a pricing error.
 *
 * The comparison covers every organization's spend, so its results belong to
 * the operator and are never served to a tenant.
 */
export class CostReconciliationService {
  private readonly now: () => number;

  constructor(private readonly deps: CostReconciliationDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Reconciles the most recent day whose figures have settled, unless it is
   * already reconciled or the provider has not yet refreshed past its end.
   * Returns the new record, or null when there was nothing to do yet.
   */
  async reconcileDue(): Promise<CostReconciliation | null> {
    const todayStart = Math.floor(this.now() / DAY_MS) * DAY_MS;
    const from = todayStart - SETTLE_DAYS * DAY_MS;
    const to = from + DAY_MS;
    const day = new Date(from).toISOString().slice(0, 10);
    if (this.deps.repo.has(day)) return null;

    const provider = await this.deps.report.costBetween(new Date(from), new Date(to));
    if (provider.refreshedAt !== null && provider.refreshedAt.getTime() < to) {
      this.deps.log.info({ day, refreshedAt: provider.refreshedAt.toISOString() }, 'cost reconciliation waiting for the provider to settle the day');
      return null;
    }
    const { totalUsd: ledgerUsd, estimatedUsd: ledgerEstimatedUsd } = this.deps.ledger.spendBetween(from, to);
    const deltaUsd = ledgerUsd - provider.costUsd;
    const tolerance = Math.max(ABSOLUTE_TOLERANCE_USD, RELATIVE_TOLERANCE * provider.costUsd);
    // Estimated rows are upper bounds, so the ledger may exceed the bill by up to their sum.
    const matched = deltaUsd >= -tolerance && deltaUsd <= ledgerEstimatedUsd + tolerance;
    const entry: CostReconciliation = {
      day,
      provider: 'anthropic',
      providerUsd: provider.costUsd,
      ledgerUsd,
      ledgerEstimatedUsd,
      status: matched ? 'matched' : 'mismatch',
      providerRefreshedAt: provider.refreshedAt?.toISOString() ?? null,
      checkedAt: new Date(this.now()).toISOString(),
    };
    this.deps.repo.record(entry);
    const fields = { day, providerUsd: entry.providerUsd, ledgerUsd, ledgerEstimatedUsd, deltaUsd };
    if (entry.status === 'mismatch') this.deps.log.warn(fields, 'cost ledger disagrees with the provider bill');
    else this.deps.log.info(fields, 'cost ledger matches the provider bill');
    return entry;
  }
}
