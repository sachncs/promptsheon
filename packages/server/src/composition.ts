import type Database from 'better-sqlite3';
import type { AppConfig } from '@promptsheon/shared';
import { DEFAULT_COST_CAPS } from './config/env.js';
import type { CostLimitConfig } from './hardening/cost-caps.js';
import { SqliteCostLedger } from './repos/cost-ledger.js';
import { LlmRouter } from './llm/router.js';
import { DEFAULT_RETRY_POLICY } from './llm/provider-error.js';
import type { Repos } from './repos/factory.js';
import { ReleaseService, type AuditWriter } from './application/release-service.js';
import { createReleaseEvaluationGate } from './application/release-evaluation.js';
import { verifyReleaseSignature } from './application/release-signing.js';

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
    allowUnpricedModels: config.llm.allowUnpricedModels ?? false,
    retry: { ...DEFAULT_RETRY_POLICY, maxAttempts: config.llm.maxRetries + 1 },
    // Base URLs sent on requests (playground, bootstrap) follow the server-wide private-network switch.
    outboundPolicy: { allowPrivateNetworks: config.server.allowPrivateNetworks ?? config.server.nodeEnv !== 'production' },
  });
}

/**
 * Builds the release service with its production promotion gates: approvals,
 * the newest completed evaluation, and a valid operator signature.
 */
export function buildReleaseService(
  repos: Pick<Repos, 'release' | 'manifest' | 'eval' | 'signingKey'>,
  auditChain: AuditWriter,
): ReleaseService {
  return new ReleaseService(repos.release, repos.manifest, auditChain, {}, createReleaseEvaluationGate(repos.eval), {
    hasValidSignature: (release, organizationId) => {
      if (!release.signedKeyId) return false;
      const key = repos.signingKey.findByIdInOrg(release.signedKeyId, organizationId);
      return Boolean(key && !key.deactivatedAt && verifyReleaseSignature(release, key.publicKeyPem));
    },
  });
}
