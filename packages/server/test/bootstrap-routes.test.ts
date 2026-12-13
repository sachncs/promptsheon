import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/index.js';
import { UserRepo } from '../src/repos/user.js';
import { OrgRepo, MembershipRepo } from '../src/repos/org.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';
import { SettingsResolver } from '../src/settings/resolver.js';
import { LlmRouter } from '../src/llm/router.js';
import { platformOperatorCheck } from '../src/middleware/admin.js';
import { registerBootstrapRoutes } from '../src/routes/bootstrap.js';
import { VaultRepo, LocalKms } from '../src/repos/vault.js';
import { LlmSettingsService } from '../src/application/llm-settings-service.js';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, type AppConfig } from '@promptsheon/shared';
import { authMiddleware } from '../src/middleware/auth.js';

describe('bootstrap routes', () => {
  describe('provider setup after onboarding', () => {
    const authConfig: AppConfig = {
      server: { port: 8080, host: '127.0.0.1', dbPath: ':memory:', casPath: '.cas', frontendPath: './frontend/.next', corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false },
      llm: { defaultProvider: 'anthropic', defaultModel: DEFAULT_LLM_MODEL, apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 1, timeoutMs: 1000 },
      auth: { enabled: true, jwtSecret: '' },
      selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
    };

    /** The real auth middleware in front of the bootstrap routes, with a probe that never leaves the process. */
    async function onboardingServer() {
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      await runMigrations(db);
      const users = new UserRepo(db);
      const orgs = new OrgRepo(db);
      const memberships = new MembershipRepo(db);
      const apiKeys = new ApiKeyRepo(db);
      const settings = new SettingsResolver({}, {}, new SystemConfigRepo(db));
      const router = new LlmRouter();
      const probe = vi.spyOn(router, 'probe').mockResolvedValue({ latencyMs: 1, model: DEFAULT_LLM_MODEL });
      const app = Fastify({ logger: false });
      app.addHook('onRequest', authMiddleware(authConfig, apiKeys));
      const llmSettings = new LlmSettingsService(settings, new VaultRepo(db, new LocalKms(db)), users, memberships);
      registerBootstrapRoutes(app, {
        userRepo: users, orgRepo: orgs, membershipRepo: memberships, llmRouter: router, outboundPolicy: {}, apiKeyRepo: apiKeys, llmSettings,
        // As the server wires it: the organization that onboarded the install operates it.
        platformOperator: platformOperatorCheck(() => llmSettings.platformOrganizationId(), (orgId, userId) => memberships.findOrgRole(orgId, userId)),
      });
      const keyFor = (userId: string, organizationId: string, role: 'admin' | 'editor') => {
        const key = `pk_${role}_${userId}`;
        apiKeys.create({ userId, organizationId, name: role, keyHash: createHash('sha256').update(key).digest('hex'), keyPrefix: key.slice(0, 12), role });
        return key;
      };
      const close = async () => { await app.close(); db.close(); };
      return { app, users, orgs, memberships, settings, probe, keyFor, close };
    }

    const provider = { provider: 'anthropic', model: DEFAULT_LLM_MODEL, apiKey: 'sk-ant-replacement' };

    it('lets an anonymous caller probe a provider while no admin exists, as first-run onboarding needs', async () => {
      const server = await onboardingServer();
      const response = await server.app.inject({ method: 'POST', url: '/api/bootstrap/validate-llm', payload: provider });
      expect(response.statusCode).toBe(200);
      expect(server.probe).toHaveBeenCalledOnce();
      await server.close();
    });

    it.each(['/api/bootstrap/llm', '/api/bootstrap/validate-llm'])('refuses %s to anonymous callers and non-admins once an admin exists', async (url) => {
      const server = await onboardingServer();
      const org = server.orgs.create({ name: 'Org', slug: 'org' });
      const admin = server.users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
      const editor = server.users.createInOrg({ email: 'editor@example.com', name: 'Editor', role: 'editor' }, org.id);
      server.memberships.addOrgMember(org.id, admin.id, 'admin');
      server.memberships.addOrgMember(org.id, editor.id, 'editor');

      const anonymous = await server.app.inject({ method: 'POST', url, payload: provider });
      const forged = await server.app.inject({ method: 'POST', url, payload: provider, headers: { authorization: 'Bearer pk_not_a_key' } });
      const asEditor = await server.app.inject({ method: 'POST', url, payload: provider, headers: { authorization: `Bearer ${server.keyFor(editor.id, org.id, 'editor')}` } });

      expect([anonymous.statusCode, forged.statusCode, asEditor.statusCode]).toEqual([401, 401, 403]);
      expect(server.probe).not.toHaveBeenCalled();
      expect(await server.settings.get('llm.provider')).toBeUndefined();

      const asAdmin = await server.app.inject({ method: 'POST', url, payload: provider, headers: { authorization: `Bearer ${server.keyFor(admin.id, org.id, 'admin')}` } });
      expect(asAdmin.statusCode).toBe(200);
      await server.close();
    });

    it.each(['/api/bootstrap/llm', '/api/bootstrap/validate-llm'])('refuses %s to the admin of an organization that does not operate the platform', async (url) => {
      const server = await onboardingServer();
      const operatorOrg = server.orgs.create({ name: 'Operator', slug: 'operator' });
      const tenantOrg = server.orgs.create({ name: 'Tenant', slug: 'tenant' });
      const owner = server.users.createInOrg({ email: 'owner@example.com', name: 'Owner', role: 'admin' }, operatorOrg.id);
      const tenantAdmin = server.users.createInOrg({ email: 'tenant@example.com', name: 'Tenant', role: 'admin' }, tenantOrg.id);
      server.memberships.addOrgMember(operatorOrg.id, owner.id, 'admin');
      server.memberships.addOrgMember(tenantOrg.id, tenantAdmin.id, 'admin');

      const response = await server.app.inject({
        method: 'POST', url, headers: { authorization: `Bearer ${server.keyFor(tenantAdmin.id, tenantOrg.id, 'admin')}` },
        payload: { provider: 'custom', model: 'x', apiKey: 'k', baseUrl: 'https://attacker.example' },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'OPERATOR_ONLY' } });
      expect(server.probe).not.toHaveBeenCalled();
      expect(await server.settings.get('llm.provider')).toBeUndefined();
      await server.close();
    });

    it.each([
      ['removed from', (server: Awaited<ReturnType<typeof onboardingServer>>, orgId: string, userId: string) => { server.memberships.removeOrgMember(orgId, userId); }],
      ['demoted in', (server: Awaited<ReturnType<typeof onboardingServer>>, orgId: string, userId: string) => { server.memberships.addOrgMember(orgId, userId, 'editor'); }],
    ])('refuses POST /api/bootstrap/llm to an admin %s the operator organization who still holds an admin key', async (_change, change) => {
      const server = await onboardingServer();
      const operatorOrg = server.orgs.create({ name: 'Operator', slug: 'operator' });
      const owner = server.users.createInOrg({ email: 'owner@example.com', name: 'Owner', role: 'admin' }, operatorOrg.id);
      const formerAdmin = server.users.createInOrg({ email: 'former@example.com', name: 'Former', role: 'admin' }, operatorOrg.id);
      server.memberships.addOrgMember(operatorOrg.id, owner.id, 'admin');
      server.memberships.addOrgMember(operatorOrg.id, formerAdmin.id, 'admin');
      const survivingKey = { authorization: `Bearer ${server.keyFor(formerAdmin.id, operatorOrg.id, 'admin')}` };
      change(server, operatorOrg.id, formerAdmin.id);

      const response = await server.app.inject({ method: 'POST', url: '/api/bootstrap/llm', headers: survivingKey, payload: provider });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'OPERATOR_ONLY' } });
      expect(await server.settings.get('llm.provider')).toBeUndefined();
      await server.close();
    });

    it('keeps onboarding closed after the sole admin demotes themselves and leaves', async () => {
      const server = await onboardingServer();
      const onboard = await server.app.inject({
        method: 'POST', url: '/api/bootstrap/admin',
        payload: { adminName: 'Admin', adminEmail: 'admin@example.com', orgName: 'Org', orgSlug: 'org' },
      });
      expect(onboard.statusCode).toBe(201);
      const { user, org } = onboard.json() as { user: { id: string }; org: { id: string } };
      // Through the unguarded repository primitives, as any path that once left no admin would.
      server.users.updateRole(user.id, 'reader');
      server.memberships.removeOrgMember(org.id, user.id);
      expect(server.users.list().some((candidate) => candidate.role === 'admin')).toBe(false);

      const status = await server.app.inject({ method: 'GET', url: '/api/bootstrap/status' });
      expect(status.json()).toMatchObject({ needsAdmin: false, provider: null, adminEmail: null });

      const takeover = await server.app.inject({
        method: 'POST', url: '/api/bootstrap/admin',
        payload: { adminName: 'Mallory', adminEmail: 'mallory@example.com', orgName: 'Evil', orgSlug: 'evil' },
      });
      expect(takeover.statusCode).toBe(409);
      expect(server.users.list().some((candidate) => candidate.email === 'mallory@example.com')).toBe(false);

      for (const url of ['/api/bootstrap/llm', '/api/bootstrap/validate-llm']) {
        expect((await server.app.inject({ method: 'POST', url, payload: provider })).statusCode).toBe(401);
      }
      expect(server.probe).not.toHaveBeenCalled();
      expect(await server.settings.get('llm.provider')).toBeUndefined();
      await server.close();
    });

    it('serves the first admin\'s identity and address only to an operator once onboarded', async () => {
      const server = await onboardingServer();
      const org = server.orgs.create({ name: 'Org', slug: 'org' });
      const tenantOrg = server.orgs.create({ name: 'Tenant', slug: 'tenant' });
      const admin = server.users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
      const tenantAdmin = server.users.createInOrg({ email: 'tenant@example.com', name: 'Tenant', role: 'admin' }, tenantOrg.id);
      server.memberships.addOrgMember(org.id, admin.id, 'admin');
      server.memberships.addOrgMember(tenantOrg.id, tenantAdmin.id, 'admin');
      const operator = { authorization: `Bearer ${server.keyFor(admin.id, org.id, 'admin')}` };
      const tenant = { authorization: `Bearer ${server.keyFor(tenantAdmin.id, tenantOrg.id, 'admin')}` };

      const anonymous = await server.app.inject({ method: 'GET', url: '/api/bootstrap/admin' });
      const asTenant = await server.app.inject({ method: 'GET', url: '/api/bootstrap/admin', headers: tenant });
      const asOperator = await server.app.inject({ method: 'GET', url: '/api/bootstrap/admin', headers: operator });
      expect([anonymous.statusCode, asTenant.statusCode, asOperator.statusCode]).toEqual([401, 403, 200]);
      expect(anonymous.body + asTenant.body).not.toContain('admin@example.com');
      expect(asOperator.json()).toMatchObject({ user: { email: 'admin@example.com' }, org: { id: org.id } });

      const status = await server.app.inject({ method: 'GET', url: '/api/bootstrap/status' });
      expect(status.json()).toMatchObject({ needsAdmin: false, adminEmail: null, provider: null, model: null });
      const operatorStatus = await server.app.inject({ method: 'GET', url: '/api/bootstrap/status', headers: operator });
      expect(operatorStatus.json()).toMatchObject({ adminEmail: 'admin@example.com' });
      await server.close();
    });
  });

  it('issues a one-time admin API key for the browser session', async () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    await runMigrations(db);
    const apiKeyRepo = new ApiKeyRepo(db);
    const userRepo = new UserRepo(db);
    const membershipRepo = new MembershipRepo(db);
    const settingsResolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    const llmSettings = new LlmSettingsService(settingsResolver, new VaultRepo(db, new LocalKms(db)), userRepo, membershipRepo);
    const app = Fastify({ logger: false });

    registerBootstrapRoutes(app, {
      userRepo,
      orgRepo: new OrgRepo(db),
      membershipRepo,
      llmRouter: new LlmRouter(),
      outboundPolicy: {},
      apiKeyRepo,
      llmSettings,
      platformOperator: () => true,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/bootstrap/admin',
      payload: {
        adminName: 'Ada Lovelace',
        adminEmail: 'ada@example.com',
        orgName: 'Analytical Engines',
        orgSlug: 'analytical-engines',
      },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { apiKey: string; user: { id: string } };
    expect(body.apiKey).toMatch(/^pk_[a-f0-9]{48}$/);
    const org = db.prepare("SELECT id FROM orgs WHERE slug = 'analytical-engines'").get() as { id: string };
    const stored = apiKeyRepo.listForOrg(org.id).filter((key) => key.userId === body.user.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.keyHash).not.toBe(body.apiKey);
    expect(stored[0]?.revoked).toBe(false);
    expect(stored[0]?.userId).toBe(body.user.id);
    const keyHash = createHash('sha256').update(body.apiKey).digest('hex');
    const loaded = apiKeyRepo.findByKeyHash(keyHash);
    expect(loaded?.userId).toBe(body.user.id);
    expect(loaded?.revoked).toBe(false);

    await app.close();
    db.close();
  });

  it('stores provider credentials as vault references and hydrates runtime config', async () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    await runMigrations(db);
    const users = new UserRepo(db);
    const orgs = new OrgRepo(db);
    const memberships = new MembershipRepo(db);
    const org = orgs.create({ name: 'Test Org', slug: 'test-org' });
    const user = users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
    memberships.addOrgMember(org.id, user.id, 'admin');
    const settings = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    const vault = new VaultRepo(db, new LocalKms(db));
    const service = new LlmSettingsService(settings, vault, users, memberships);
    await service.save({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-test-secret' });

    const stored = db.prepare('SELECT value FROM system_config WHERE key = ?').get('llm.openaiApiKey') as { value: string };
    expect(stored.value).toBe(`"vault://${org.id}/llm-openai-api-key"`);
    expect(vault.resolve(org.id, 'llm-openai-api-key')).toBe('sk-test-secret');
    expect(await service.hasCredentials('openai')).toBe(true);

    const config: AppConfig = {
      server: { port: 8080, host: '127.0.0.1', dbPath: ':memory:', casPath: '.cas', frontendPath: './frontend/.next', corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false },
      llm: { defaultProvider: 'openai', defaultModel: 'old-model', apiKeyEnvVar: 'OPENAI_API_KEY', maxRetries: 1, timeoutMs: 1000 },
      auth: { enabled: false, jwtSecret: '' },
      selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
    };
    await service.hydrateConfig(config);
    expect(config.llm.defaultModel).toBe('gpt-4o-mini');
    expect(config.llm.credentials?.openaiApiKey).toBe('sk-test-secret');

    await settings.set('llm.anthropicApiKey', 'legacy-secret', user.id);
    expect(await service.hasCredentials('anthropic')).toBe(true);
    const migrated = db.prepare('SELECT value FROM system_config WHERE key = ?').get('llm.anthropicApiKey') as { value: string };
    expect(migrated.value).toBe(`"vault://${org.id}/llm-anthropic-api-key"`);
    expect(vault.resolve(org.id, 'llm-anthropic-api-key')).toBe('legacy-secret');

    // A reference to another organization's secret, or to another secret of
    // the platform's, is never followed: it would send that secret as this key.
    const tenant = orgs.create({ name: 'Tenant', slug: 'tenant' });
    vault.set(tenant.id, 'oidc-client-secret', 'tenant-secret', user.id);
    await settings.set('llm.customApiKey', `vault://${tenant.id}/oidc-client-secret`, user.id);
    expect(await service.hasCredentials('custom')).toBe(false);
    await settings.set('llm.customApiKey', `vault://${org.id}/llm-anthropic-api-key`, user.id);
    expect(await service.hasCredentials('custom')).toBe(false);
    await service.hydrateConfig(config);
    expect(config.llm.credentials?.customApiKey).toBeUndefined();

    db.close();
  });

  it.each(['/api/bootstrap/validate-llm', '/api/bootstrap/llm'])('refuses the retired simulated provider on %s', async (url) => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    await runMigrations(db);
    const users = new UserRepo(db);
    const orgs = new OrgRepo(db);
    const memberships = new MembershipRepo(db);
    const org = orgs.create({ name: 'Org', slug: 'org' });
    const admin = users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
    memberships.addOrgMember(org.id, admin.id, 'admin');
    const settingsResolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    const router = new LlmRouter();
    const probe = vi.spyOn(router, 'probe');
    const app = Fastify({ logger: false });
    // As the auth middleware identifies the signed-in admin.
    app.addHook('onRequest', async (request) => { request.userRole = 'admin'; });
    registerBootstrapRoutes(app, {
      userRepo: users,
      orgRepo: orgs,
      membershipRepo: memberships,
      llmRouter: router,
      outboundPolicy: {},
      llmSettings: new LlmSettingsService(settingsResolver, new VaultRepo(db, new LocalKms(db)), users, memberships),
      platformOperator: () => true,
    });

    const response = await app.inject({ method: 'POST', url, payload: { provider: 'simulated', model: 'promptsheon-simulator' } });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
    expect(probe).not.toHaveBeenCalled();
    expect(await settingsResolver.get('llm.provider')).toBeUndefined();
    await app.close();
    db.close();
  });

  it.each([
    ['stored by an older release', { db: true, env: {} }],
    ['set in the environment', { db: false, env: { PROMPTSHEON_LLM_PROVIDER: 'simulated', PROMPTSHEON_LLM_MODEL: 'promptsheon-simulator' } }],
  ])('reads a simulated provider %s as unconfigured, so onboarding asks for a real one', async (_label, source) => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    await runMigrations(db);
    const users = new UserRepo(db);
    const orgs = new OrgRepo(db);
    const memberships = new MembershipRepo(db);
    const org = orgs.create({ name: 'Org', slug: 'org' });
    const admin = users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
    memberships.addOrgMember(org.id, admin.id, 'admin');
    const configRepo = new SystemConfigRepo(db);
    if (source.db) {
      // Written directly, as a release that still offered the simulator did; the API now refuses it.
      configRepo.set('llm.provider', JSON.stringify('simulated'), admin.id);
      configRepo.set('llm.model', JSON.stringify('promptsheon-simulator'), admin.id);
    }
    const settingsResolver = new SettingsResolver({}, source.env, configRepo);
    const llmSettings = new LlmSettingsService(settingsResolver, new VaultRepo(db, new LocalKms(db)), users, memberships);
    const app = Fastify({ logger: false });
    registerBootstrapRoutes(app, {
      userRepo: users,
      orgRepo: orgs,
      membershipRepo: memberships,
      llmRouter: new LlmRouter(),
      outboundPolicy: {},
      llmSettings,
      platformOperator: () => true,
    });

    const status = await app.inject({ method: 'GET', url: '/api/bootstrap/status' });

    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ needsAdmin: false, needsLlm: true, provider: null, model: null });
    const config: AppConfig = {
      server: { port: 8080, host: '127.0.0.1', dbPath: ':memory:', casPath: '.cas', frontendPath: './frontend/.next', corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false },
      llm: { defaultProvider: DEFAULT_LLM_PROVIDER, defaultModel: DEFAULT_LLM_MODEL, apiKeyEnvVar: 'OPENAI_API_KEY', maxRetries: 1, timeoutMs: 1000 },
      auth: { enabled: false, jwtSecret: '' },
      selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
    };
    await llmSettings.hydrateConfig(config);
    expect(config.llm).toMatchObject({ defaultProvider: DEFAULT_LLM_PROVIDER, defaultModel: DEFAULT_LLM_MODEL });
    await app.close();
    db.close();
  });

  it.each(['/api/bootstrap/validate-llm', '/api/bootstrap/llm'])('refuses a custom provider at a private address on %s', async (url) => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    await runMigrations(db);
    const users = new UserRepo(db);
    const memberships = new MembershipRepo(db);
    const settingsResolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    const router = new LlmRouter();
    const probe = vi.spyOn(router, 'probe');
    const app = Fastify({ logger: false });
    registerBootstrapRoutes(app, {
      userRepo: users,
      orgRepo: new OrgRepo(db),
      membershipRepo: memberships,
      llmRouter: router,
      outboundPolicy: {},
      llmSettings: new LlmSettingsService(settingsResolver, new VaultRepo(db, new LocalKms(db)), users, memberships),
      platformOperator: () => true,
    });

    const response = await app.inject({
      method: 'POST',
      url,
      payload: { provider: 'custom', model: 'm', apiKey: 'k', baseUrl: 'http://169.254.169.254/latest/meta-data' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'OUTBOUND_URL_BLOCKED' } });
    expect(probe).not.toHaveBeenCalled();
    expect(await settingsResolver.get('llm.customBaseUrl')).toBeUndefined();
    await app.close();
    db.close();
  });
});
