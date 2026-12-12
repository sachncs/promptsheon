import { describe, it, expect } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { authMiddleware, LAST_USED_REFRESH_MS } from '../src/middleware/auth.js';
import type { ApiKey, AppConfig } from '@promptsheon/shared';
import type { ApiKeyRepo } from '../src/repos/api-key.js';

type HeaderMap = Record<string, string | string[] | undefined>;

function makeReq(headers: HeaderMap, url = '/api/workspaces'): FastifyRequest {
  return {
    url,
    headers: headers as unknown as FastifyRequest['headers'],
  } as unknown as FastifyRequest;
}

interface MockReply {
  code: number;
  body: unknown;
  reply: FastifyReply;
}

function makeReply(): MockReply {
  const state = { code: 200 as number, body: undefined as unknown };
  const reply = {
    code(c: number) {
      state.code = c;
      return this;
    },
    send(b: unknown) {
      state.body = b;
      return this;
    },
  } as unknown as FastifyReply;
  return {
    reply,
    get code() { return state.code; },
    get body() { return state.body; },
  };
}

/** The fields each test sets on the key it looks up; the rest take {@link KEY_DEFAULTS}. */
type ApiKeyLookup = Pick<ApiKey, 'id' | 'userId' | 'role' | 'revoked'> & Partial<ApiKey>;

const KEY_DEFAULTS: Omit<ApiKey, 'id' | 'userId' | 'role' | 'revoked'> = {
  organizationId: null,
  name: 'test key',
  keyHash: 'hash',
  keyPrefix: 'psk_',
  expiresAt: null,
  lastUsed: null,
  createdAt: '2024-01-01T00:00:00Z',
};

function makeApiKeyRepo(opts: {
  find?: (keyHash: string) => ApiKeyLookup | null;
  updateLastUsed?: (id: string) => void;
}): ApiKeyRepo {
  const repo: Pick<ApiKeyRepo, 'findByKeyHash' | 'updateLastUsed'> = {
    findByKeyHash: (keyHash) => {
      const key = opts.find?.(keyHash) ?? null;
      return key && { ...KEY_DEFAULTS, ...key };
    },
    updateLastUsed: opts.updateLastUsed ?? (() => undefined),
  };
  // authMiddleware only looks keys up and stamps their last use.
  return repo as unknown as ApiKeyRepo;
}

const baseConfig: AppConfig = {
  server: {
    port: 8080,
    host: '127.0.0.1',
    dbPath: 'test.db',
    casPath: '.test-cas',
    frontendPath: './frontend/dist',
    corsOrigin: '',
    logLevel: 'info',
    nodeEnv: 'test',
    fipsMode: false,
  },
  llm: {
    defaultProvider: 'openai',
    defaultModel: 'gpt-4',
    apiKeyEnvVar: 'OPENAI_API_KEY',
    maxRetries: 5,
    timeoutMs: 120000,
  },
  auth: {
    enabled: true,
    jwtSecret: 'test-secret',
  },
  selfEvolve: {
    enabled: false,
    defaultCooldownSec: 900,
    maxConcurrent: 3,
  },
};

describe('authMiddleware (issue #45 — X-User-Id bypass fix)', () => {
  it('rejects 401 when auth is enabled and only X-User-Id is sent', async () => {
    const apiKeyRepo = makeApiKeyRepo({});
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({
      'x-user-id': 'admin',
      'x-org-id': 'o1',
    });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(401);
    expect(mock.body).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Missing authorization header' },
    });
  });

  it('rejects 401 when auth is enabled and there is no Authorization header at all', async () => {
    const apiKeyRepo = makeApiKeyRepo({});
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({});
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(401);
  });

  it('accepts Bearer token and stamps the verified identity on the request', async () => {
    const apiKeyRepo = makeApiKeyRepo({
      find: () => ({
        id: 'k1',
        userId: 'u1',
        organizationId: 'org-1',
        role: 'admin',
        revoked: false,
      }),
      updateLastUsed: () => undefined,
    });
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({ authorization: 'Bearer abc123' });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(200);
    expect(req.userId).toBe('u1');
    expect(req.userRole).toBe('admin');
    expect(req.principal).toEqual({
      type: 'User',
      id: 'u1',
      orgId: 'org-1',
      role: 'admin',
    });
  });

  it('accepts the HttpOnly browser session cookie with the same organization scope', async () => {
    const apiKeyRepo = makeApiKeyRepo({
      find: () => ({
        id: 'k-cookie',
        userId: 'u-cookie',
        organizationId: 'org-cookie',
        role: 'admin',
        revoked: false,
      }),
    });
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({ cookie: 'other=value; promptsheon_session=cookie-token' });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(200);
    expect(req.principal).toEqual({
      type: 'User',
      id: 'u-cookie',
      orgId: 'org-cookie',
      role: 'admin',
    });
  });

  it('does not fall back to a cookie when an unsupported authorization scheme is supplied', async () => {
    const apiKeyRepo = makeApiKeyRepo({
      find: () => ({
        id: 'k-cookie',
        userId: 'u-cookie',
        organizationId: 'org-cookie',
        role: 'admin',
        revoked: false,
      }),
    });
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({ authorization: 'Basic not-a-bearer', cookie: 'promptsheon_session=cookie-token' });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(401);
  });

  it('rejects revoked Bearer tokens with 401', async () => {
    const apiKeyRepo = makeApiKeyRepo({
      find: () => ({ id: 'k1', userId: 'u1', role: 'admin', revoked: true }),
    });
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({ authorization: 'Bearer abc' });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(401);
  });

  it('rejects expired Bearer tokens with 401', async () => {
    const apiKeyRepo = makeApiKeyRepo({
      find: () => ({
        id: 'k1',
        userId: 'u1',
        role: 'admin',
        revoked: false,
        expiresAt: '2020-01-01T00:00:00Z',
      }),
    });
    const mw = authMiddleware(baseConfig, apiKeyRepo);
    const req = makeReq({ authorization: 'Bearer abc' });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(401);
  });

  it('uses an explicit development principal when auth is disabled', async () => {
    const config: AppConfig = {
      ...baseConfig,
      auth: { enabled: false, jwtSecret: '' },
    };
    const mw = authMiddleware(config, makeApiKeyRepo({}));
    const req = makeReq({ 'x-user-id': 'ignored' });
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(200);
    expect(req.userId).toBe('development');
    expect(req.principal).toEqual({ type: 'System', id: 'development' });
  });

  it('uses the configured local system identity when one is available', async () => {
    const config: AppConfig = {
      ...baseConfig,
      auth: { enabled: false, jwtSecret: '' },
    };
    const mw = authMiddleware(config, makeApiKeyRepo({}), { systemUserId: () => 'admin-1' });
    const req = makeReq({});
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(200);
    expect(req.userId).toBe('admin-1');
    expect(req.principal).toEqual({ type: 'System', id: 'admin-1' });
  });

  it('tags the request as bootstrap on /api/bootstrap/* paths', async () => {
    const mw = authMiddleware(baseConfig, makeApiKeyRepo({}));
    const req = makeReq({}, '/api/bootstrap/admin');
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(200);
    expect(req.userId).toBe('bootstrap');
  });

  it('lets the SCIM route validate its protocol token and binds its configured org', async () => {
    const config: AppConfig = {
      ...baseConfig,
      auth: { ...baseConfig.auth, scimOrganizationId: 'org-scim' },
    };
    const mw = authMiddleware(config, makeApiKeyRepo({}));
    const req = makeReq({}, '/api/scim/v2/Users');
    const mock = makeReply();
    await mw(req, mock.reply);
    expect(mock.code).toBe(200);
    expect(req.userId).toBe('scim');
    expect(req.agentOrgId).toBe('org-scim');
    expect(req.orgContextBypass).toBe(true);
  });

  it('tags the request as public on the documented public paths', async () => {
    const mw = authMiddleware(baseConfig, makeApiKeyRepo({}));
    for (const path of ['/api/health', '/api/ready', '/api/openapi.json', '/api/audit/verify', '/api/audit/state']) {
      const req = makeReq({}, path);
      const mock = makeReply();
      await mw(req, mock.reply);
      expect(mock.code).toBe(200);
      expect(req.userId).toBe('public');
    }
  });
  describe('recording when a key was last used', () => {
    const keyUsedAt = (lastUsed: string | null): ApiKeyLookup => ({ id: 'k1', userId: 'u1', organizationId: 'org-1', role: 'admin', revoked: false, lastUsed });
    const authenticate = async (repo: ApiKeyRepo): Promise<{ req: FastifyRequest; code: number }> => {
      const req = makeReq({ authorization: 'Bearer pk_token' });
      const mock = makeReply();
      await authMiddleware(baseConfig, repo)(req, mock.reply);
      return { req, code: mock.code };
    };

    it('does not write on every request: a key used within the refresh window is left as it is', async () => {
      const updates: string[] = [];
      const recent = new Date(Date.now() - LAST_USED_REFRESH_MS / 2).toISOString();
      await authenticate(makeApiKeyRepo({ find: () => keyUsedAt(recent), updateLastUsed: (id) => updates.push(id) }));
      expect(updates).toEqual([]);
    });

    it('refreshes a key never used or last used before the refresh window', async () => {
      const updates: string[] = [];
      const stale = new Date(Date.now() - LAST_USED_REFRESH_MS * 2).toISOString();
      await authenticate(makeApiKeyRepo({ find: () => keyUsedAt(stale), updateLastUsed: (id) => updates.push(id) }));
      await authenticate(makeApiKeyRepo({ find: () => keyUsedAt(null), updateLastUsed: (id) => updates.push(id) }));
      expect(updates).toEqual(['k1', 'k1']);
    });

    it('still authenticates the request when the last-used time cannot be written', async () => {
      const { req, code } = await authenticate(makeApiKeyRepo({
        find: () => keyUsedAt(null),
        updateLastUsed: () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); },
      }));
      expect(code).toBe(200);
      expect(req.userId).toBe('u1');
    });
  });
});
