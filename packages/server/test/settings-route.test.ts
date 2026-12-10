import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  beforeEach(async () => {
    db = buildTestDb();
    resolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1', 'admin'); });
    registerSettingsRoutes(app, resolver);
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
});
