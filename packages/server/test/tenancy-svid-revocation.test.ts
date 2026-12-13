import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AppConfig } from '@promptsheon/shared';
import { authMiddleware } from '../src/middleware/auth.js';
import { orgContextMiddleware } from '../src/middleware/org-context.js';
import { registerIdentityRoutes } from '../src/routes/identity.js';
import { IdentityService } from '../src/application/identity-service.js';
import { AgentIdentityRepo } from '../src/repos/agent-identity.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import { MembershipRepo } from '../src/repos/org.js';
import { generateSvidSigningKey } from '../src/identity/svid.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { CedarAuthorizer, installDefaultAuthorizer } from '../src/policy/gate.js';
import { buildDbAtVersion, migrateToLatest, seedTenant, type SeededTenant } from './tenancy-fixtures.js';

const config: AppConfig = {
  server: {
    port: 8080, host: '127.0.0.1', dbPath: 'test.db', casPath: '.test-cas', frontendPath: './frontend/dist',
    corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false,
  },
  llm: { defaultProvider: 'openai', defaultModel: 'gpt-4', apiKeyEnvVar: 'OPENAI_API_KEY', maxRetries: 5, timeoutMs: 120000 },
  auth: { enabled: true, jwtSecret: 'test-secret' },
  selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
};

const ADMIN_TOKEN = 'psk_admin_token_for_revocation_test';

// No Cedar authorizer is installed: the route gates fall through, so this
// exercises authentication and revocation, not the identity policy.
describe('SVID revocation through the auth chain and identity routes', () => {
  const keys = generateSvidSigningKey();
  let db: Database.Database;
  let app: FastifyInstance;
  let tenant: SeededTenant;

  beforeEach(async () => {
    // Identity routes are Cedar-gated, as in production, where the boot sequence installs the policy.
    const authorizer = new CedarAuthorizer({});
    authorizer.load();
    installDefaultAuthorizer(authorizer);
    db = buildDbAtVersion(0);
    migrateToLatest(db);
    tenant = seedTenant(db, 'a');
    const apiKeys = new ApiKeyRepo(db);
    apiKeys.create({
      userId: tenant.userId,
      organizationId: tenant.orgId,
      name: 'admin',
      keyHash: createHash('sha256').update(ADMIN_TOKEN).digest('hex'),
      keyPrefix: 'psk_admin',
      role: 'admin',
    });
    const identities = new AgentIdentityRepo(db);

    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', authMiddleware(config, apiKeys, {
      svid: { publicKeyPem: keys.publicKey, isRevoked: (token) => identities.isSvidRevoked(token) },
    }));
    app.addHook('preHandler', orgContextMiddleware({ membershipRepo: new MembershipRepo(db) }));
    registerIdentityRoutes(app, { service: new IdentityService(identities) });
    // A route the default SVID scopes (`gateway`) admit.
    app.get('/v1/models', async () => ({ ok: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('rejects an SVID once it has been revoked through DELETE /api/identity/:id', async () => {
    const minted = await app.inject({
      method: 'POST',
      url: '/api/identity/svid',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: { agentId: 'agent-1', organizationId: tenant.orgId, signingKeyPem: keys.privateKey },
    });
    expect(minted.statusCode).toBe(201);
    const { id, token } = minted.json<{ id: string; token: string }>();

    const probe = () => app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `SVID ${token}` } });
    expect((await probe()).statusCode).toBe(200);

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/identity/${id}`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(revoked.statusCode).toBe(204);

    const afterRevoke = await probe();
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.json<{ error: { code: string } }>().error.code).toBe('SVID_REVOKED');
  });
});
