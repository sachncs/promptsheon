import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Message, TextBlock } from '@strands-agents/sdk';
import type { AppConfig } from '@promptsheon/shared';
import { LlmSettingsService } from '../src/application/llm-settings-service.js';
import { createModel } from '../src/agents/model.js';
import { buildLlmRouter } from '../src/composition.js';
import { loadConfig } from '../src/config/env.js';
import { providerBaseUrl, VENDOR_API_BASES } from '../src/llm/provider-endpoint.js';
import { MembershipRepo, OrgRepo } from '../src/repos/org.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';
import { UserRepo } from '../src/repos/user.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { SettingsResolver } from '../src/settings/resolver.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';

/*
 * A provider's key goes only to that provider's endpoint. Each fake host
 * below records every request it gets; the custom host stands for a
 * third-party gateway an admin configured once, which must never receive the
 * Anthropic or OpenAI key, whether the default provider was switched back or
 * one agent node overrides it. No real provider is reached.
 */

const MODEL = 'test-model';
const STORED_KEYS = { anthropic: 'sk-ant-stored', openai: 'sk-openai-stored', custom: 'sk-custom-stored' } as const;
const ENV_KEYS = { ANTHROPIC_API_KEY: 'sk-ant-env', OPENAI_API_KEY: 'sk-openai-env' } as const;

interface Recorded {
  path: string;
  headers: IncomingHttpHeaders;
}

interface FakeHost {
  url: string;
  recorded: Recorded[];
  server: Server;
}

/** Answers Anthropic Messages or OpenAI Chat Completions, streamed or not, as the path and body ask. */
function answer(recorded: Recorded[]) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    req.on('end', () => {
      recorded.push({ path: req.url ?? '', headers: req.headers });
      const stream = raw ? (JSON.parse(raw) as { stream?: boolean }).stream === true : false;
      if ((req.url ?? '').includes('/messages')) {
        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 },
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
          { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ];
        for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
        return;
      }
      if (!stream) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [
        { id: 'c1', object: 'chat.completion.chunk', created: 0, model: MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] },
        { id: 'c1', object: 'chat.completion.chunk', created: 0, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
      ];
      for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  };
}

async function startHost(): Promise<FakeHost> {
  const recorded: Recorded[] = [];
  const server = createServer(answer(recorded));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, recorded, server };
}

/** The custom gateway, and the hosts standing in for the Anthropic and OpenAI APIs. */
let custom: FakeHost;
let anthropic: FakeHost;
let openai: FakeHost;

beforeAll(async () => { [custom, anthropic, openai] = await Promise.all([startHost(), startHost(), startHost()]); });
afterAll(async () => {
  await Promise.all([custom, anthropic, openai].map((host) => new Promise<void>((resolve) => host.server.close(() => resolve()))));
});
beforeEach(() => {
  for (const host of [custom, anthropic, openai]) host.recorded.length = 0;
  for (const [name, value] of Object.entries(ENV_KEYS)) vi.stubEnv(name, value);
  vi.stubEnv('ANTHROPIC_BASE_URL', anthropic.url);
  vi.stubEnv('OPENAI_BASE_URL', openai.url);
  vi.stubEnv('LLM_BASE_URL', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

async function streamText(model: ReturnType<typeof createModel>): Promise<void> {
  for await (const event of model.stream([new Message({ role: 'user', content: [new TextBlock('ping')] })])) void event;
}

/** Every header value a request carried, to look for a key in. */
function headerValues(recorded: readonly Recorded[]): string[] {
  return recorded.flatMap(({ headers }) => Object.values(headers).flatMap((value) => (Array.isArray(value) ? value : [value ?? ''])));
}

/** Asserts the custom host was never called, so no key of any other provider reached it. */
function expectCustomHostUntouched(): void {
  expect(custom.recorded).toEqual([]);
}

/**
 * A running configuration hydrated from stored settings, as the server's is:
 * the custom provider configured first, with its own base and key, then the
 * Anthropic and OpenAI keys saved, ending on `finalProvider`.
 */
async function configuredServer(finalProvider: 'anthropic' | 'openai' | 'custom'): Promise<{ config: AppConfig; resolver: SettingsResolver; settings: LlmSettingsService; close: () => void }> {
  const db = buildTestDb();
  const users = new UserRepo(db);
  const memberships = new MembershipRepo(db);
  const org = new OrgRepo(db).create({ name: 'Org', slug: 'org' });
  const admin = users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
  memberships.addOrgMember(org.id, admin.id, 'admin');
  const resolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
  const settings = new LlmSettingsService(resolver, new VaultRepo(db, new LocalKms(db)), users, memberships);
  const config = buildTestConfig({ credentials: {}, allowUnpricedModels: true });
  delete config.llm.baseUrls;
  await settings.hydrateConfig(config);
  await settings.save({ provider: 'custom', model: MODEL, apiKey: STORED_KEYS.custom, baseUrl: custom.url });
  await settings.save({ provider: 'openai', model: MODEL, apiKey: STORED_KEYS.openai });
  await settings.save({ provider: 'anthropic', model: MODEL, apiKey: STORED_KEYS.anthropic });
  if (finalProvider !== 'anthropic') await settings.save({ provider: finalProvider, model: MODEL });
  return { config, resolver, settings, close: () => db.close() };
}

describe('providerBaseUrl', () => {
  it('takes the override, then the provider\'s configured base, then its variable, then its vendor API', () => {
    const configured = { anthropic: 'https://configured-anthropic.example', openai: 'https://configured-openai.example', custom: 'https://gateway.example' };

    expect(providerBaseUrl('anthropic', { override: 'https://override.example', configured })).toBe('https://override.example');
    expect(providerBaseUrl('anthropic', { configured })).toBe('https://configured-anthropic.example');
    expect(providerBaseUrl('anthropic', { configured: { custom: configured.custom } })).toBe(anthropic.url);
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    expect(providerBaseUrl('anthropic', { configured: { custom: configured.custom } })).toBe(VENDOR_API_BASES.anthropic);
  });

  it('never gives one provider another provider\'s configured base or variable', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', undefined);
    vi.stubEnv('OPENAI_BASE_URL', undefined);
    vi.stubEnv('LLM_BASE_URL', 'https://env-gateway.example');

    expect(providerBaseUrl('anthropic', { configured: { custom: 'https://gateway.example', openai: 'https://oa.example' } })).toBe(VENDOR_API_BASES.anthropic);
    expect(providerBaseUrl('openai', { configured: { custom: 'https://gateway.example', anthropic: 'https://an.example' } })).toBe(VENDOR_API_BASES.openai);
    expect(providerBaseUrl('custom', { configured: { anthropic: 'https://an.example' } })).toBe('https://env-gateway.example');
    vi.stubEnv('LLM_BASE_URL', undefined);
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://an-env.example');
    expect(providerBaseUrl('custom', { configured: { anthropic: 'https://an.example', openai: 'https://oa.example' } })).toBeUndefined();
  });
});

describe('a custom base configured once, then the default switched back to a vendor provider', () => {
  it.each([
    ['anthropic', () => anthropic, STORED_KEYS.anthropic],
    ['openai', () => openai, STORED_KEYS.openai],
  ] as const)('sends %s agent calls and gateway calls to that provider\'s own endpoint, never to the custom host', async (provider, host, key) => {
    const server = await configuredServer(provider);
    try {
      expect(server.config.llm.defaultProvider).toBe(provider);
      expect(server.config.llm.baseUrls?.custom).toBe(custom.url);

      await streamText(createModel(server.config));
      await buildLlmRouter(server.config).complete({ prompt: 'ping', model: MODEL, temperature: 0, provider });

      expectCustomHostUntouched();
      expect(host().recorded).toHaveLength(2);
      expect(headerValues(host().recorded).filter((value) => value.includes(key))).toHaveLength(2);
    } finally {
      server.close();
    }
  });
});

describe('a per-node provider override while the custom provider is the default', () => {
  it.each([
    ['anthropic', () => anthropic, STORED_KEYS.anthropic, '/v1/messages'],
    ['openai', () => openai, STORED_KEYS.openai, '/v1/chat/completions'],
  ] as const)('sends a node overridden to %s to that provider\'s endpoint, with its key, and never the custom host', async (provider, host, key, path) => {
    const server = await configuredServer('custom');
    try {
      expect(server.config.llm.defaultProvider).toBe('custom');

      await streamText(createModel(server.config, { provider, modelId: MODEL }));

      expectCustomHostUntouched();
      expect(host().recorded.map((request) => request.path)).toEqual([path]);
      expect(headerValues(host().recorded).some((value) => value.includes(key))).toBe(true);
    } finally {
      server.close();
    }
  });

  it('still sends the default custom provider to the custom host with only the custom key', async () => {
    const server = await configuredServer('custom');
    try {
      await streamText(createModel(server.config));

      expect(custom.recorded).toHaveLength(1);
      const sent = headerValues(custom.recorded);
      expect(sent.some((value) => value.includes(STORED_KEYS.custom))).toBe(true);
      for (const foreign of [STORED_KEYS.anthropic, STORED_KEYS.openai, ...Object.values(ENV_KEYS)]) {
        expect(sent.some((value) => value.includes(foreign))).toBe(false);
      }
    } finally {
      server.close();
    }
  });
});

describe('both ANTHROPIC_BASE_URL and OPENAI_BASE_URL set', () => {
  it('sends each provider to its own variable on the agent path and the router alike, and gives the custom provider neither', async () => {
    const config = loadConfig();
    config.llm.credentials = { anthropicApiKey: STORED_KEYS.anthropic, openaiApiKey: STORED_KEYS.openai, customApiKey: STORED_KEYS.custom };
    config.llm.allowUnpricedModels = true;
    config.llm.maxRetries = 0;
    const router = buildLlmRouter(config);

    await streamText(createModel(config, { provider: 'openai', modelId: MODEL }));
    await router.complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'openai' });
    await streamText(createModel(config, { provider: 'anthropic', modelId: MODEL }));
    await router.complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'anthropic' });

    expect(openai.recorded.map((request) => request.path)).toEqual(['/v1/chat/completions', '/v1/chat/completions']);
    expect(anthropic.recorded.map((request) => request.path)).toEqual(['/v1/messages', '/v1/messages']);
    expect(headerValues(openai.recorded).some((value) => value.includes(STORED_KEYS.anthropic))).toBe(false);
    expect(headerValues(anthropic.recorded).some((value) => value.includes(STORED_KEYS.openai))).toBe(false);
    expect(() => createModel(config, { provider: 'custom', modelId: MODEL })).toThrow(/requires llm.baseUrls.custom or LLM_BASE_URL/);
    await expect(router.complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'custom' })).rejects.toMatchObject({ kind: 'configuration' });
    expectCustomHostUntouched();
  });
});

describe('a custom base stored by an older release under llm.baseUrl', () => {
  it('is moved to llm.customBaseUrl on read and used only by the custom provider', async () => {
    const server = await configuredServer('anthropic');
    try {
      await server.resolver.delete('llm.customBaseUrl');
      await server.resolver.set('llm.baseUrl', custom.url);
      delete server.config.llm.baseUrls;

      await server.settings.hydrateConfig(server.config);

      expect(server.config.llm.baseUrls).toEqual({ custom: custom.url });
      expect(await server.resolver.get('llm.customBaseUrl')).toBe(custom.url);
      expect(await server.resolver.get('llm.baseUrl')).toBeUndefined();
      await streamText(createModel(server.config));
      expectCustomHostUntouched();
      expect(anthropic.recorded).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});

describe('a per-request base URL override with no key of its own', () => {
  it.each(['anthropic', 'openai', 'custom'] as const)('never sends the stored or environment %s key to the caller\'s endpoint', async (provider) => {
    const server = await configuredServer('anthropic');
    try {
      server.config.llm.maxRetries = 0;
      const router = buildLlmRouter(server.config);

      await expect(router.complete({ prompt: 'ping', model: MODEL, temperature: 0, provider, baseUrl: custom.url })).rejects.toMatchObject({ kind: 'configuration' });

      expectCustomHostUntouched();
    } finally {
      server.close();
    }
  });

  it('still sends a caller key to the caller\'s endpoint', async () => {
    const server = await configuredServer('anthropic');
    try {
      await buildLlmRouter(server.config).complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'anthropic', baseUrl: custom.url, apiKey: 'sk-caller' });

      const sent = headerValues(custom.recorded);
      expect(sent.some((value) => value.includes('sk-caller'))).toBe(true);
      expect(sent.some((value) => value.includes(STORED_KEYS.anthropic) || value.includes(ENV_KEYS.ANTHROPIC_API_KEY))).toBe(false);
    } finally {
      server.close();
    }
  });
});
