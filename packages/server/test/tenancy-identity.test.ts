import { describe, it, expect } from 'vitest';
import { sign, createPrivateKey } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from '@promptsheon/shared';
import { authMiddleware } from '../src/middleware/auth.js';
import { assertOrgScope } from '../src/middleware/org-context.js';
import { generateSvidSigningKey, mintSVID, verifySVID } from '../src/identity/svid.js';
import type { ApiKeyRepo } from '../src/repos/api-key.js';

const config: AppConfig = {
  server: {
    port: 8080, host: '127.0.0.1', dbPath: 'test.db', casPath: '.test-cas', frontendPath: './frontend/dist',
    corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false,
  },
  llm: { defaultProvider: 'openai', defaultModel: 'gpt-4', apiKeyEnvVar: 'OPENAI_API_KEY', maxRetries: 5, timeoutMs: 120000 },
  auth: { enabled: true, jwtSecret: 'test-secret' },
  selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
};

/** Signs an arbitrary payload exactly as mintSVID does, so malformed claims reach the verifier. */
function signPayload(payload: Record<string, unknown>, privateKeyPem: string): string {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = sign(null, bytes, createPrivateKey(privateKeyPem));
  return `svid_${bytes.toString('base64url')}.${signature.toString('base64url')}`;
}

function claims(overrides: Record<string, unknown>): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'promptsheon', sub: 'agent-1', org: 'org-a', iat: now, nbf: now, exp: now + 600,
    scope: ['gateway'], cls: 'internal', ...overrides,
  };
}

describe('SVID organization claim', () => {
  const keys = generateSvidSigningKey();

  it('rejects a correctly signed SVID that carries no organization', () => {
    const { org: _org, ...withoutOrg } = claims({});
    expect(verifySVID(signPayload(withoutOrg, keys.privateKey), keys.publicKey)).toBeNull();
  });

  it('rejects a correctly signed SVID whose organization is empty', () => {
    expect(verifySVID(signPayload(claims({ org: '' }), keys.privateKey), keys.publicKey)).toBeNull();
  });

  it('rejects a correctly signed SVID whose scope is not a list of strings', () => {
    expect(verifySVID(signPayload(claims({ scope: [1] }), keys.privateKey), keys.publicKey)).toBeNull();
  });

  it('refuses to mint an SVID without an organization', () => {
    expect(() => mintSVID({ agentId: 'agent-1', orgId: '', signingKey: keys.privateKey })).toThrow();
  });
});

describe('assertOrgScope', () => {
  async function appWith(orgId: string | undefined): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      if (orgId) request.orgContext = { userId: 'u', orgId, role: 'admin' };
    });
    app.get('/orgs/:id', async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!assertOrgScope(request, id, reply)) return reply;
      return reply.send({ ok: true });
    });
    await app.ready();
    return app;
  }

  it('fails closed when the request carries no organization', async () => {
    const app = await appWith(undefined);
    const response = await app.inject({ method: 'GET', url: '/orgs/org-a' });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it('refuses another organization and admits the caller\'s own', async () => {
    const app = await appWith('org-b');
    expect((await app.inject({ method: 'GET', url: '/orgs/org-a' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/orgs/org-b' })).statusCode).toBe(200);
    await app.close();
  });
});

describe('SVID revocation', () => {
  const keys = generateSvidSigningKey();
  const apiKeyRepo = {} as ApiKeyRepo;

  async function authenticate(revoked: ReadonlySet<string>, token: string): Promise<number> {
    const app = Fastify({ logger: false });
    app.addHook('preHandler', authMiddleware(config, apiKeyRepo, {
      svidPublicKeyPem: keys.publicKey,
      isSvidRevoked: (candidate) => revoked.has(candidate),
    }));
    app.get('/api/things', async () => ({ ok: true }));
    await app.ready();
    const response = await app.inject({ method: 'GET', url: '/api/things', headers: { authorization: `SVID ${token}` } });
    await app.close();
    return response.statusCode;
  }

  it('rejects a revoked SVID even though its signature and lifetime are valid', async () => {
    const token = mintSVID({ agentId: 'agent-1', orgId: 'org-a', signingKey: keys.privateKey });
    expect(await authenticate(new Set([token]), token)).toBe(401);
  });

  it('accepts an SVID that has not been revoked', async () => {
    const token = mintSVID({ agentId: 'agent-1', orgId: 'org-a', signingKey: keys.privateKey });
    expect(await authenticate(new Set(), token)).toBe(200);
  });
});
