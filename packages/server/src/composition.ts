import type Database from 'better-sqlite3';
import type { AppConfig } from '@promptsheon/shared';
import { DEFAULT_COST_CAPS } from './config/env.js';
import type { CostLimitConfig } from './hardening/cost-caps.js';
import { SqliteCostLedger } from './repos/cost-ledger.js';
import { LlmRouter } from './llm/router.js';
import { DEFAULT_RETRY_POLICY } from './llm/provider-error.js';

/**
 * Builds the spend caps handed to the executor. Spend is persisted in the
 * database so a restart cannot reset a rolling daily cap; unset caps fall back
 * to {@link DEFAULT_COST_CAPS} so production never runs uncapped.
 */
export function buildCostCap(config: AppConfig, db: Database.Database): CostLimitConfig {
  const caps = { ...DEFAULT_COST_CAPS, ...config.costCaps };
  return { ...caps, ledger: new SqliteCostLedger(db) };
}

/** Builds the provider router so `llm.timeoutMs` and `llm.maxRetries` take effect. */
export function buildLlmRouter(config: AppConfig): LlmRouter {
  return new LlmRouter(config.llm.credentials, config.llm.baseUrl, undefined, {
    timeoutMs: config.llm.timeoutMs,
    retry: { ...DEFAULT_RETRY_POLICY, maxAttempts: config.llm.maxRetries + 1 },
  });
}
