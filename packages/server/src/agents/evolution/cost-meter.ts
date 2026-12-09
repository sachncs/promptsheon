/** Raised when an evolution run would spend past its cost budget. */
export class BudgetExceededError extends Error {
  constructor(readonly budgetUsd: number, readonly spentUsd: number) {
    super(`cost budget ${budgetUsd} exceeded (spent ${spentUsd})`);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Tracks every dollar an evolution run spends against one budget.
 *
 * Callers must call {@link CostMeter.ensureCanSpend} before each spend
 * (execution, judge call, reviser call) and {@link CostMeter.record} after
 * it, so a run can overshoot by at most one call it could not price in
 * advance.
 */
export class CostMeter {
  private spent = 0;

  constructor(private readonly budgetUsd: number) {}

  /** Total recorded spend in USD. */
  get spentUsd(): number {
    return this.spent;
  }

  /** Throws {@link BudgetExceededError} unless `estimateUsd` still fits in the budget. */
  ensureCanSpend(estimateUsd = 0): void {
    if (this.spent >= this.budgetUsd || this.spent + estimateUsd > this.budgetUsd) {
      throw new BudgetExceededError(this.budgetUsd, this.spent);
    }
  }

  /** Adds a completed call's cost to the running total. */
  record(costUsd: number): void {
    this.spent += costUsd;
  }
}
