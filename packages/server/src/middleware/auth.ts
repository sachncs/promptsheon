import type { FastifyRequest, FastifyReply } from 'fastify';
import { METRICS_PATH } from '../routes/metrics.js';
import { createHash } from 'node:crypto';
import type { ApiKey, AppConfig } from '@promptsheon/shared';
import type { ApiKeyRepo } from '../repos/api-key.js';
import { verifySVID } from '../identity/svid.js';
import { agentScopeAllows } from './agent-scope.js';
import type { Principal } from '../policy/principal.js';
import { readBrowserSessionCookie } from '../auth/session-cookie.js';
import { INCOMING_WEBHOOK_RECEIVE_PREFIX } from '../routes/webhooks-incoming.js';

declare module 'fastify' {
  interface FastifyRequest {
    userId?: string;
    userRole?: string;
    agentOrgId?: string;
    agentClassification?: string;
    principal?: Principal;
  }
}

const BOOTSTRAP_PREFIX = '/api/bootstrap/';
const SCIM_PREFIX = '/api/scim/v2/';
/** Routes of an audit replica; they check the replication token themselves. */
const AUDIT_REPLICATION_PATHS = new Set(['/api/audit/ingest', '/api/audit/replication-state']);
const PUBLIC_PATHS = new Set([
  '/api/openapi.json',
  '/api/health',
  '/api/ready',
  '/api/audit/verify',
  '/api/audit/state',
  '/api/auth/logout',
]);

/**
 * SVID verification settings. The revocation check is required alongside the
 * public key so a server cannot accept SVIDs while ignoring revocations.
 */
export interface SvidAuthOptions {
  /** Operator public key (PEM) that SVID signatures are verified against. */
  publicKeyPem: string;
  /** Reports whether `token` was revoked (DELETE /api/identity/:id); consulted after the signature check. */
  isRevoked: (token: string) => boolean;
}

/** Optional collaborators of {@link authMiddleware}. */
export interface AuthMiddlewareOptions {
  /** Enables `Authorization: SVID` authentication; without it SVID requests get 503. */
  svid?: SvidAuthOptions;
  /** Resolves the development principal used when authentication is disabled. */
  systemUserId?: () => string | undefined;
}

/**
 * Auth middleware — Bearer + SVID authentication with an explicit
 * development system principal when authentication is disabled.
 *
 *  - `Authorization: Bearer <token>` → sha256 lookup in api_keys.
 *  - `Authorization: SVID <token>`   → ed25519 verification against
 *    the operator signing key (`PROMPTSHEON_SVID_PUBLIC_KEY_PEM`
 *    resolved at startup for v1; the per-org signing
 *    key lookup wires in through SigningKeyRepo in AG-7). On
 *    success the request is stamped with `principal: 'Agent'`
 *    + the SVID subject + org + classification so the Cedar
 *    gate can authorize the action.
 *
 * An SVID that `svid.isRevoked` reports as revoked (DELETE
 * /api/identity/:id) is rejected with 401 even while its signature
 * and lifetime are still valid. A valid SVID reaches only the routes
 * its `scope` claim names in `AGENT_SCOPE_ROUTES`; any other route
 * answers 403 `AGENT_SCOPE_FORBIDDEN`.
 *
 * A Bearer key stamps a `User` principal carrying the key's own role.
 * That role is only a ceiling: `orgContextMiddleware` replaces it with
 * the lesser of it and the caller's current membership role before any
 * route authorizes the request.
 *
 * When auth is enabled (the production default), any request
 * without a Bearer / SVID header is rejected with 401. When auth is
 * disabled, requests receive an explicit development system principal;
 * request headers are never interpreted as identity data.
 *
 * Public paths (`/api/openapi.json`, `/api/health`, `/api/ready`,
 * `/api/audit/verify`, `/api/audit/state`, `/api/bootstrap/...`)
 * bypass the auth check and tag the request as `bootstrap` or
 * `public`. A bootstrap request that carries a valid credential is
 * still identified, so its routes can demand an admin once onboarding
 * is over. The SVID route (`/api/identity/...`) is registered
 * AFTER this middleware and depends on the
 * startup config to be set.
 */
export function authMiddleware(
  config: AppConfig,
  apiKeyRepo: ApiKeyRepo,
  opts: AuthMiddlewareOptions = {},
) {
  const svid = opts.svid;
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith(BOOTSTRAP_PREFIX)) {
      request.userId = 'bootstrap';
      request.orgContextBypass = true;
      // Onboarding runs before any credential exists, so a missing or bad
      // credential is not rejected here; routes that change an installed
      // server check the identified caller themselves.
      if (!config.auth.enabled) {
        request.userRole = 'admin';
        return;
      }
      const caller = await findApiKeyCaller(apiKeyRepo, sessionToken(request));
      if (caller) stampUser(request, caller, apiKeyRepo);
      return;
    }
    // SCIM validates its own protocol bearer token in the route adapter.
    // Bind it to the configured organization before normal API-key auth.
    if (request.url.startsWith(SCIM_PREFIX)) {
      request.userId = 'scim';
      request.agentOrgId = config.auth.scimOrganizationId;
      request.orgContextBypass = true;
      return;
    }
    const path = request.url.split('?')[0] ?? '';
    // The primary's replicator presents the replica's ingest token, not an API
    // key; the replication routes verify it, and exist only when it is set.
    if (config.auditReplica?.ingestToken && AUDIT_REPLICATION_PATHS.has(path)) {
      request.userId = 'audit-replicator';
      request.orgContextBypass = true;
      return;
    }
    // A scraper presents the metrics token, not an API key; the metrics route
    // verifies it, and exists only when it is set.
    if (config.metrics && path === METRICS_PATH) {
      request.userId = 'metrics-scraper';
      request.orgContextBypass = true;
      return;
    }
    if (PUBLIC_PATHS.has(path)) {
      request.userId = 'public';
      request.orgContextBypass = true;
      return;
    }
    // A webhook delivery proves itself with its HMAC signature, verified by
    // the receive route against the webhook's own secret; it has no API key.
    if (request.method === 'POST' && path.startsWith(INCOMING_WEBHOOK_RECEIVE_PREFIX)) {
      request.userId = 'webhook';
      request.orgContextBypass = true;
      return;
    }

    if (!config.auth.enabled) {
      const systemUserId = opts.systemUserId?.() ?? 'development';
      request.userId = systemUserId;
      request.userRole = 'admin';
      request.principal = { type: 'System', id: systemUserId };
      request.orgContextBypass = true;
      return;
    }

    const authHeader = request.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('SVID ')) {
      if (!svid) {
        return reply.code(503).send({
          error: {
            code: 'SVID_PUBLIC_KEY_NOT_CONFIGURED',
            message: 'PROMPTSHEON_SVID_PUBLIC_KEY_PEM is not set; SVID auth is unavailable',
          },
        });
      }
      const token = authHeader.slice(5);
      const v = verifySVID(token, svid.publicKeyPem);
      if (v === null) {
        return reply.code(401).send({
          error: { code: 'INVALID_SVID', message: 'SVID failed signature or freshness check' },
        });
      }
      if (svid.isRevoked(token)) {
        return reply.code(401).send({
          error: { code: 'SVID_REVOKED', message: 'SVID has been revoked' },
        });
      }
      // Default deny: an agent reaches only the routes its scopes name in
      // AGENT_SCOPE_ROUTES, whatever the route's own organization check would allow.
      if (!agentScopeAllows(v.payload.scope, request.method, request.routeOptions.url)) {
        return reply.code(403).send({
          error: { code: 'AGENT_SCOPE_FORBIDDEN', message: 'the agent credential\'s scope does not cover this route' },
        });
      }
      request.userId = v.payload.sub;
      request.agentOrgId = v.payload.org;
      request.agentClassification = v.payload.cls;
      request.orgContextBypass = true;
      request.principal = {
        type: 'Agent',
        id: v.payload.sub,
        orgId: v.payload.org,
        classification: v.payload.cls,
      };
      return;
    }

    const token = sessionToken(request);
    if (token) {
      const caller = await checkApiKey(apiKeyRepo, token);
      if (typeof caller === 'string') {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: caller } });
      }
      stampUser(request, caller, apiKeyRepo);
      return;
    }

    return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Missing authorization header' } });
  };
}

/** An API key that passed every check, with the organization it is scoped to. */
type ApiKeyCaller = ApiKey & { organizationId: string };

/** The bearer token, or the browser session cookie when no Authorization header is sent. */
function sessionToken(request: FastifyRequest): string | undefined {
  const authHeader = request.headers.authorization;
  if (authHeader === undefined) return readBrowserSessionCookie(request.headers.cookie);
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
}

/** Resolves a token to its API key, or to the reason it is refused. */
async function checkApiKey(apiKeyRepo: ApiKeyRepo, token: string): Promise<ApiKeyCaller | string> {
  const apiKey = await apiKeyRepo.findByKeyHash(createHash('sha256').update(token).digest('hex'));
  if (!apiKey || apiKey.revoked) return 'Invalid API key';
  if (apiKey.expiresAt && new Date(apiKey.expiresAt) < new Date()) return 'API key expired';
  if (!apiKey.organizationId) return 'API key has no organization scope';
  return { ...apiKey, organizationId: apiKey.organizationId };
}

/** The caller behind a valid token, or undefined when there is no token or it is refused. */
async function findApiKeyCaller(apiKeyRepo: ApiKeyRepo, token: string | undefined): Promise<ApiKeyCaller | undefined> {
  if (!token) return undefined;
  const caller = await checkApiKey(apiKeyRepo, token);
  return typeof caller === 'string' ? undefined : caller;
}

/**
 * How stale a key's last-used time may get before a request refreshes it.
 * Refreshing it on every request made every authenticated read a database
 * write, which cost a commit per request and failed reads whenever another
 * process held the write lock.
 */
export const LAST_USED_REFRESH_MS = 60_000;

function stampUser(request: FastifyRequest, apiKey: ApiKeyCaller, apiKeyRepo: ApiKeyRepo): void {
  request.userId = apiKey.userId;
  request.userRole = apiKey.role;
  request.principal = { type: 'User', id: apiKey.userId, orgId: apiKey.organizationId, role: apiKey.role };
  recordKeyUse(request, apiKey, apiKeyRepo);
}

/** Refreshes the key's last-used time when it is stale; bookkeeping that fails never fails the request. */
function recordKeyUse(request: FastifyRequest, apiKey: ApiKeyCaller, apiKeyRepo: ApiKeyRepo): void {
  const lastUsedMs = apiKey.lastUsed === null ? Number.NaN : Date.parse(apiKey.lastUsed);
  if (Date.now() - lastUsedMs < LAST_USED_REFRESH_MS) return;
  try {
    apiKeyRepo.updateLastUsed(apiKey.id);
  } catch (error) {
    request.log?.warn({ err: error, apiKeyId: apiKey.id }, 'API key last-used time could not be recorded');
  }
}
