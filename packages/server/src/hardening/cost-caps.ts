/** Spend caps and the ledger that backs them. */
export interface CostLimitConfig {
  /** Per-call USD cap. Hard reject (throw) if estimated cost > this. */
  perInvocationUsd: number;
  /** Org-level daily cap. */
  orgDailyUsd: number;
  /** Capability-level daily cap. */
  capabilityDailyUsd: number;
  /** Where spend is recorded; use a persistent ledger so caps survive restarts. */
  ledger: CostLedger;
}

/** Rolling 24-hour spend record consulted by {@link checkCostCap}. */
export interface CostLedger {
  record(orgId: string, capabilityId: string, costUsd: number): void;
  todayUsed(orgId: string, capabilityId?: string): number;
}

export interface CostCheckInput {
  orgId: string;
  capabilityId: string;
  estimatedCostUsd: number;
  config: CostLimitConfig;
}

export interface CostCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Check whether a proposed LLM call is allowed under the configured caps.
 * Returns allowed=false with a reason when blocked.
 *
 * @param _legacyOptions Ignored. Model failover was removed; the parameter
 * remains only so existing callers compile and should be dropped.
 */
export function checkCostCap(input: CostCheckInput, _legacyOptions?: { allowFailover?: boolean }): CostCheckResult {
  const { orgId, capabilityId, estimatedCostUsd, config } = input;
  // Every comparison below is false for NaN, which would silently allow the call.
  if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) {
    return { allowed: false, reason: 'cost estimate is not a finite non-negative number' };
  }
  if (estimatedCostUsd > config.perInvocationUsd) {
    return { allowed: false, reason: `per-invocation $${config.perInvocationUsd} exceeded` };
  }
  if (config.ledger.todayUsed(orgId) + estimatedCostUsd > config.orgDailyUsd) {
    return { allowed: false, reason: `org-daily $${config.orgDailyUsd} exceeded` };
  }
  if (config.ledger.todayUsed(orgId, capabilityId) + estimatedCostUsd > config.capabilityDailyUsd) {
    return { allowed: false, reason: `capability-daily $${config.capabilityDailyUsd} exceeded` };
  }
  return { allowed: true };
}

/** Record cost after an invocation in the configured ledger. */
export function recordCost(orgId: string, capabilityId: string, costUsd: number, config: CostLimitConfig): void {
  config.ledger.record(orgId, capabilityId, costUsd);
}
