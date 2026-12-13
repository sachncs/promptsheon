import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { RateLimitPluginOptions } from '@fastify/rate-limit';
import type { AppConfig } from '@promptsheon/shared';
import { DEFAULT_COST_CAPS } from './config/env.js';
import type { CostLimitConfig } from './hardening/cost-caps.js';
import { ChaosConfig } from './hardening/chaos.js';
import { SqliteCostLedger } from './repos/cost-ledger.js';
import { LlmRouter, providerOutboundPolicy } from './llm/router.js';
import { DEFAULT_RETRY_POLICY } from './llm/provider-error.js';
import type { Repos } from './repos/factory.js';
import { ReleaseService, type ReleaseAudit, type ReleaseServiceDependencies } from './application/release-service.js';
import { createReleaseEvaluationGate, type ReleaseEvaluationSource } from './application/release-evaluation.js';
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

/**
 * Builds the failure-injection registry, or `undefined` unless chaos testing is
 * enabled (`server.chaosEnabled`; production refuses it). Without a registry
 * the executor injects nothing and the chaos admin routes are not registered.
 */
export function buildChaosConfig(config: AppConfig): ChaosConfig | undefined {
  return config.server.chaosEnabled ? new ChaosConfig() : undefined;
}

/**
 * Builds the provider router so `llm.timeoutMs` and `llm.maxRetries` take
 * effect, reading credentials and base URLs from `config` on every call.
 */
export function buildLlmRouter(config: AppConfig): LlmRouter {
  return new LlmRouter(config.llm.credentials, config.llm.baseUrls, undefined, {
    timeoutMs: config.llm.timeoutMs,
    allowUnpricedModels: config.llm.allowUnpricedModels ?? false,
    retry: { ...DEFAULT_RETRY_POLICY, maxAttempts: config.llm.maxRetries + 1 },
    // Base URLs sent on requests (playground, bootstrap) follow the server-wide private-network switch.
    outboundPolicy: providerOutboundPolicy(config.server),
    // Settings saved at runtime replace config.llm's credentials; read them per call.
    configured: () => ({ credentials: config.llm.credentials, baseUrls: config.llm.baseUrls }),
  });
}

/**
 * What the promotion gate reads: a release's eval runs and the evaluation
 * datasets of its capability, every one of which must pass. A release the
 * organization cannot see has no datasets, so it cannot pass.
 */
export function releaseEvaluationSource(repos: Pick<Repos, 'release' | 'eval' | 'dataset'>): ReleaseEvaluationSource {
  return {
    findRunsByReleaseIdInOrg: (releaseId, organizationId) => repos.eval.findRunsByReleaseIdInOrg(releaseId, organizationId),
    datasetIdsForReleaseInOrg: (releaseId, organizationId) => {
      const release = repos.release.findByIdInOrg(releaseId, organizationId);
      return release ? repos.dataset.findByCapabilityIdInOrg(release.capabilityId, organizationId).map((dataset) => dataset.id) : [];
    },
  };
}

/**
 * Builds the release service with its production promotion gates: approvals
 * from members currently holding the approver or admin role, a passing
 * evaluation of every dataset of the release's capability by the product's
 * own runs, and a valid operator signature.
 */
export function buildReleaseService(
  repos: Pick<Repos, 'release' | 'manifest' | 'eval' | 'signingKey' | 'dataset' | 'membership'>,
  auditChain: ReleaseAudit,
  dependencies: Omit<ReleaseServiceDependencies, 'voterRole'> = {},
): ReleaseService {
  const voterRole = (organizationId: string, userId: string) => repos.membership.findOrgRole(organizationId, userId);
  return new ReleaseService(repos.release, repos.manifest, auditChain, { ...dependencies, voterRole }, createReleaseEvaluationGate(releaseEvaluationSource(repos)), {
    hasValidSignature: (release, organizationId) => {
      if (!release.signedKeyId) return false;
      const key = repos.signingKey.findByIdInOrg(release.signedKeyId, organizationId);
      return Boolean(key && !key.deactivatedAt && verifyReleaseSignature(release, key.publicKeyPem));
    },
  });
}

const RATE_LIMIT_WINDOW = '1 minute';
const TOO_MANY_REQUESTS = 429;

/**
 * How many times the per-caller budget one client address may spend in total.
 * The address limit runs before authentication so it also bounds requests the
 * auth hook rejects (credential guessing, body floods); it is a multiple of the
 * per-caller budget so several users behind one NAT or proxy are not throttled
 * by each other's traffic.
 */
export const ADDRESS_RATE_LIMIT_MULTIPLIER = 10;

/**
 * Rate-limit key for a request: the authenticated principal (scoped to its
 * organization) when there is one, otherwise the client address. System
 * principals are shared (every caller when auth is disabled, every bootstrap
 * or replication peer), so their key also carries the client address.
 */
function rateLimitKey(request: FastifyRequest): string {
  const principal = request.principal;
  if (!principal) return `ip:${request.ip}`;
  return principal.type === 'System'
    ? `${principal.type}:${principal.id}:${request.ip}`
    : `${principal.type}:${principal.orgId}:${principal.id}`;
}

/**
 * Options for `@fastify/rate-limit`: a per-address limit of
 * `max * ADDRESS_RATE_LIMIT_MULTIPLIER` requests per minute, applied at
 * `onRequest` so every request counts, including those authentication later
 * rejects. The per-caller limit is {@link createPrincipalRateLimitHook}.
 */
export function buildRateLimitOptions(max: number): RateLimitPluginOptions {
  return { max: max * ADDRESS_RATE_LIMIT_MULTIPLIER, timeWindow: RATE_LIMIT_WINDOW, hook: 'onRequest' };
}

/** Raised when a caller exceeds its budget; the error handler maps it to a 429 envelope. */
class RateLimitExceededError extends Error {
  readonly statusCode = TOO_MANY_REQUESTS;

  constructor(retryAfterSeconds: number) {
    super(`Rate limit exceeded, retry in ${retryAfterSeconds} seconds`);
    this.name = 'RateLimitExceededError';
  }
}

/**
 * Builds the per-caller limiter: `max` requests per minute for each
 * authenticated principal (see the key above), or per address when the
 * request has none. Add it as a `preHandler` after the authentication hook so
 * the principal is known; requires `@fastify/rate-limit` to be registered.
 */
export function createPrincipalRateLimitHook(app: FastifyInstance, max: number): preHandlerAsyncHookHandler {
  const limit = app.createRateLimit({ max, timeWindow: RATE_LIMIT_WINDOW, keyGenerator: rateLimitKey });
  return async (request, reply) => {
    const result = await limit(request);
    if (result.isAllowed) return;
    reply.header('x-ratelimit-limit', result.max);
    reply.header('x-ratelimit-remaining', result.remaining);
    reply.header('x-ratelimit-reset', result.ttlInSeconds);
    if (!result.isExceeded) return;
    reply.header('retry-after', result.ttlInSeconds);
    throw new RateLimitExceededError(result.ttlInSeconds);
  };
}
