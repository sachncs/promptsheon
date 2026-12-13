import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerSettingsRoutes } from '../src/routes/settings.js';
import { SettingsResolver } from '../src/settings/resolver.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

describe('settings routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let resolver: SettingsResolver;
  let refreshed: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(async () => {
    db = buildTestDb();
    resolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1', 'admin'); });
    refreshed = vi.fn<() => Promise<void>>(async () => undefined);
    registerSettingsRoutes(app, resolver, { outboundPolicy: { allowPrivateNetworks: false }, onLlmSettingChanged: refreshed });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const put = (key: string, value: unknown) => app.inject({ method: 'PUT', url: `/api/settings/${key}`, payload: { value } });

  it('refuses the retired simulated provider as the LLM provider and keeps the stored one', async () => {
    expect((await put('llm.provider', 'anthropic')).statusCode).toBe(200);

    const response = await put('llm.provider', 'simulated');

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
    expect(await resolver.get('llm.provider')).toBe('anthropic');
  });

  it('accepts every provider the server can call', async () => {
    for (const provider of ['openai', 'anthropic', 'bedrock', 'custom']) {
      const response = await put('llm.provider', provider);
      expect(response.statusCode, provider).toBe(200);
      expect(response.json()).toEqual({ key: 'llm.provider', value: provider });
    }
  });

  it('leaves settings without a typed shape free-form', async () => {
    const response = await put('otl.sample_ratio', 0.5);

    expect(response.statusCode).toBe(200);
    expect(await resolver.get('otl.sample_ratio')).toBe(0.5);
  });

  it('applies a saved provider setting to the running configuration', async () => {
    expect((await put('llm.provider', 'openai')).statusCode).toBe(200);
    expect((await put('llm.model', 'claude-haiku-5-5')).statusCode).toBe(200);
    expect(refreshed).toHaveBeenCalledTimes(2);

    await put('otl.sample_ratio', 0.5);
    expect(refreshed).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a private address', 'http://127.0.0.1:8080/v1'],
    ['a cloud metadata address', 'http://169.254.169.254/latest'],
    ['localhost', 'http://localhost:11434/v1'],
  ])('refuses %s as the provider base URL, which the provider key is sent to', async (_label, url) => {
    const response = await put('llm.customBaseUrl', url);

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'OUTBOUND_URL_BLOCKED' } });
    expect(await resolver.get('llm.customBaseUrl')).toBeUndefined();
    expect(refreshed).not.toHaveBeenCalled();
  });

  it('refuses a provider base URL that is not a URL, and an empty model', async () => {
    expect((await put('llm.customBaseUrl', 'not a url')).statusCode).toBe(422);
    expect((await put('llm.model', '')).statusCode).toBe(422);
  });

  it('refuses the retired shared base URL setting, naming the custom provider setting that replaced it', async () => {
    const response = await put('llm.baseUrl', 'https://gateway.example.com/v1');

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: { code: 'SETTING_RENAMED', message: 'llm.baseUrl is now llm.customBaseUrl' } });
    expect(await resolver.get('llm.baseUrl')).toBeUndefined();
    expect(refreshed).not.toHaveBeenCalled();
  });

  it('saves a custom provider base URL that passes the outbound policy', async () => {
    // A public address literal, so the policy check needs no DNS lookup; nothing is called.
    const response = await put('llm.customBaseUrl', 'https://1.1.1.1/v1');

    expect(response.statusCode).toBe(200);
    expect(await resolver.get('llm.customBaseUrl')).toBe('https://1.1.1.1/v1');
    expect(refreshed).toHaveBeenCalledTimes(1);
  });
});
