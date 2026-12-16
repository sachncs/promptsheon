import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AppConfig } from '@promptsheon/shared';
import { registerRoutes, type AppDeps } from '../../src/routes/index.js';
import { registerErrorHandler } from '../../src/routes/error-handler.js';
import { authMiddleware } from '../../src/middleware/auth.js';
import { orgContextMiddleware } from '../../src/middleware/org-context.js';
import { accessMatrixGate, requireClassifiedRoute } from '../../src/middleware/access-gate.js';
import { platformOperatorCheck } from '../../src/middleware/admin.js';
import { CedarAuthorizer, installDefaultAuthorizer } from '../../src/policy/gate.js';
import { buildRepos } from '../../src/repos/factory.js';
import { AuditChain } from '../../src/audit/chain.js';
import { ExecutableAllowList } from '../../src/preconditions/executables.js';
import { SseHub } from '../../src/sse/hub.js';
import { buildTestDb } from '../helpers/db.js';
import { seedTenant, type SeededTenant } from '../tenancy-fixtures.js';

/**
 * One caller of the harness: a member of an organization holding an API key.
 * The key's role is a ceiling; the effective role is the lower of it and the
 * membership role, as in production.
 */
export type CallerName =
  | 'admin'
  | 'approver'
  | 'editor'
  | 'viewer'
  /** Demoted to editor, but still holding the admin key minted before the demotion. */
  | 'demotedAdmin';

/** Membership role and key role for each {@link CallerName}. */
const CALLERS: Record<CallerName, { member: string; key: string }> = {
  admin: { member: 'admin', key: 'admin' },
  approver: { member: 'approver', key: 'admin' },
  editor: { member: 'editor', key: 'editor' },
  viewer: { member: 'viewer', key: 'reader' },
  demotedAdmin: { member: 'editor', key: 'admin' },
};

/** A route as Fastify registered it. */
export interface RegisteredRoute {
  method: string;
  url: string;
}

/** A booted app with seeded organizations and a bearer token per caller. */
export interface RouteHarness {
  app: FastifyInstance;
  db: Database.Database;
  routes: RegisteredRoute[];
  /** The organization whose admins are platform operators. */
  operator: SeededTenant;
  /** Two ordinary tenant organizations. */
  a: SeededTenant;
  b: SeededTenant;
  /** Bearer token for a caller in a seeded organization. */
  token(org: SeededTenant, caller: CallerName): string;
  /** User id of a caller in a seeded organization. */
  userId(org: SeededTenant, caller: CallerName): string;
  close(): Promise<void>;
}

const SEEDED_AT = '2026-01-01T00:00:00Z';

const config: AppConfig = {
  server: {
    port: 8080, host: '127.0.0.1', dbPath: ':memory:', casPath: '/tmp/promptsheon-route-harness-cas', frontendPath: '',
    corsOrigin: '', logLevel: 'silent', nodeEnv: 'test', fipsMode: false,
  },
  llm: { defaultProvider: 'anthropic', defaultModel: 'claude-haiku', apiKeyEnvVar: 'PROMPTSHEON_API_KEY', maxRetries: 0, timeoutMs: 1_000 },
  auth: { enabled: true, jwtSecret: 'route-harness-secret' },
  selfEvolve: { enabled: false, defaultCooldownSec: 0, maxConcurrent: 1 },
};

/**
 * Stand-in for collaborators the access checks never need: any property read
 * yields another stand-in, and calling one throws. A route that reaches one
 * before refusing a caller it should refuse answers 500, which the access
 * tests count as a missing check.
 */
function unused(): never {
  const target = function stub() { /* reached only past the access checks */ };
  const proxy: unknown = new Proxy(target, {
    get: (_target, property) => (property === 'then' ? undefined : proxy),
    apply: () => { throw new Error('route harness: collaborator reached'); },
    construct: () => { throw new Error('route harness: collaborator reached'); },
  });
  return proxy as never;
}

/** Optional settings read as plain values rather than collaborators. */
const UNSET_SETTINGS = new Set<string>(['metricsToken', 'scimBearerToken', 'scimOrganizationId']);

/** Token that enables the audit replica's ingest routes, so the harness registers every route there is. */
const REPLICA_INGEST_TOKEN = 'route-harness-replica-token';

/** The user a caller is: seedTenant already made its user an admin member, and that user is the admin caller. */
function callerUserId(org: SeededTenant, caller: string): string {
  return caller === 'admin' ? org.userId : `${org.userId}-${caller}`;
}

function seedCallers(db: Database.Database, org: SeededTenant, tokens: Map<string, string>): void {
  for (const [name, roles] of Object.entries(CALLERS)) {
    const userId = callerUserId(org, name);
    if (name !== 'admin') {
      db.prepare('INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(userId, `${userId}@example.test`, userId, SEEDED_AT, SEEDED_AT);
      db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
        .run(org.orgId, userId, roles.member, SEEDED_AT);
    }
    const token = `psk_harness_${org.orgId}_${name}`;
    db.prepare(`INSERT INTO api_keys (id, user_id, organization_id, name, key_hash, key_prefix, role, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`key-${org.orgId}-${name}`, userId, org.orgId, name, createHash('sha256').update(token).digest('hex'), token.slice(0, 12), roles.key, SEEDED_AT);
    tokens.set(`${org.orgId}/${name}`, token);
  }
}

/**
 * Boots every route through the production composition (`registerRoutes`)
 * behind the production access chain: API-key authentication, organization
 * context with the effective role, the access matrix gate, the Cedar policy
 * and the platform-operator check. Collaborators beyond the repositories are
 * stand-ins, so the harness proves who a route admits, not what it does.
 */
export async function buildRouteHarness(): Promise<RouteHarness> {
  const authorizer = new CedarAuthorizer({});
  authorizer.load();
  installDefaultAuthorizer(authorizer);

  const db = buildTestDb();
  const operator = seedTenant(db, 'op');
  const a = seedTenant(db, 'a');
  const b = seedTenant(db, 'b');
  const tokens = new Map<string, string>();
  for (const org of [operator, a, b]) seedCallers(db, org, tokens);

  const repos = buildRepos(db);
  const hub = new SseHub();
  const real: Partial<AppDeps> = {
    nodeEnvironment: 'test',
    authEnabled: true,
    db,
    evalRouteConfig: { allowedHosts: [], allowPrivateNetworks: false },
    e2eSessionEnabled: false,
    allowUnpricedModels: false,
    sseHub: hub,
    auditChain: new AuditChain(db, false),
    platformOperator: platformOperatorCheck(() => operator.orgId, (orgId, userId) => repos.membership.findOrgRole(orgId, userId)),
    membershipRepo: repos.membership,
    orgRepo: repos.org,
    userRepo: repos.user,
    apiKeyRepo: repos.apiKey,
    workspaceRepo: repos.workspace,
    projectRepo: repos.project,
    capabilityRepo: repos.capability,
    versionRepo: repos.version,
    releaseRepo: repos.release,
    executionRepo: repos.execution,
    scheduleRepo: repos.schedule,
    manifestRepo: repos.manifest,
    preconditionRepo: repos.precondition,
    preconditionExecutables: ExecutableAllowList.of([]),
    alertRepo: repos.alert,
    datasetRepo: repos.dataset,
    evalRepo: repos.eval,
    runEventRepo: repos.runEvent,
    outgoingWebhookRepo: repos.outgoingWebhook,
    releaseOverlayRepo: repos.releaseOverlay,
    conversationSessions: repos.conversationSession,
    getActiveGoals: () => [],
    // Optional route groups, enabled so the harness registers every route.
    auditReplicaIngestToken: REPLICA_INGEST_TOKEN,
    chaosConfig: unused(),
  };
  const deps = new Proxy(real, {
    get: (target, property: string) => {
      if (property in target) return target[property as keyof AppDeps];
      return UNSET_SETTINGS.has(property) ? undefined : unused();
    },
  }) as AppDeps;

  const platformOperator = real.platformOperator;
  if (platformOperator === undefined) throw new Error('route harness: platformOperator unset');
  const app = Fastify({ logger: false });
  const routes: RegisteredRoute[] = [];
  app.addHook('onRoute', requireClassifiedRoute);
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      if (method !== 'HEAD') routes.push({ method, url: route.url });
    }
  });
  registerErrorHandler(app);
  app.addHook('preHandler', authMiddleware(config, repos.apiKey));
  app.addHook('preHandler', orgContextMiddleware({ membershipRepo: repos.membership }));
  app.addHook('preHandler', accessMatrixGate({ platformOperator }));
  await registerRoutes(app, deps);
  await app.ready();

  return {
    app,
    db,
    routes,
    operator,
    a,
    b,
    token(org, caller) {
      const token = tokens.get(`${org.orgId}/${caller}`);
      if (token === undefined) throw new Error(`route harness: no ${caller} in ${org.orgId}`);
      return token;
    },
    userId: callerUserId,
    async close() {
      hub.destroy();
      await app.close();
      db.close();
    },
  };
}
