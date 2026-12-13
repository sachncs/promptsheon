import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { LlmSettingsService } from '../src/application/llm-settings-service.js';
import { buildLlmRouter } from '../src/composition.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { computeCostUsd } from '../src/llm/pricing.js';
import { LlmRouter, type LlmCompleteRequest, type LlmStreamChunk } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { MembershipRepo, OrgRepo } from '../src/repos/org.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';
import { UserRepo } from '../src/repos/user.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { SettingsResolver } from '../src/settings/resolver.js';
import { CLAUDE_MODEL_ID } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { startOpenAiWire, type OpenAiWire } from './helpers/openai-wire.js';
import { testOrgContext } from './helpers/org-context.js';

/*
 * The OpenAI-compatible upstream client (`openai` and OpenAI-style `custom`
 * providers) against a local endpoint serving documented OpenAI wire-format
 * protocol fixtures (test/fixtures/openai/README.md). No model is called.
 *
 * The model id is Claude Haiku throughout, as served by an OpenAI-compatible
 * proxy: it is the only model the price table knows, and the gateway refuses
 * models whose spend it cannot price.
 */

const MODEL = CLAUDE_MODEL_ID;
const PROVIDER_KEY = 'sk-fixture-provider-key';
const NO_RETRY = { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 };

let wire: OpenAiWire;

beforeEach(async () => { wire = await startOpenAiWire(); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await wire.close();
});

async function collect(source: AsyncIterable<LlmStreamChunk>): Promise<LlmStreamChunk[]> {
  const chunks: LlmStreamChunk[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
}

/** A router whose `custom` provider is the local endpoint, as an operator would configure it. */
function customRouter(options: ConstructorParameters<typeof LlmRouter>[3] = {}): LlmRouter {
  return new LlmRouter({ customApiKey: PROVIDER_KEY }, { custom: `${wire.url}/v1` }, undefined, { retry: NO_RETRY, ...options });
}

const ask = (overrides: Partial<LlmCompleteRequest> = {}): LlmCompleteRequest => ({
  prompt: 'Say something.',
  model: MODEL,
  temperature: 0,
  provider: 'custom',
  ...overrides,
});

/** Provider settings saved the way onboarding saves them: key in the vault, the rest in settings. */
async function savedProviderConfig(input: { provider: 'openai' | 'custom'; baseUrl?: string }): Promise<{ config: AppConfig; settings: SettingsResolver; llm: LlmSettingsService; close: () => void }> {
  const db = buildTestDb();
  const users = new UserRepo(db);
  const orgs = new OrgRepo(db);
  const memberships = new MembershipRepo(db);
  const org = orgs.create({ name: 'Org', slug: 'org' });
  const admin = users.createInOrg({ email: 'admin@example.com', name: 'Admin', role: 'admin' }, org.id);
  memberships.addOrgMember(org.id, admin.id, 'admin');
  const resolver = new SettingsResolver({}, {}, new SystemConfigRepo(db));
  const settings = new LlmSettingsService(resolver, new VaultRepo(db, new LocalKms(db)), users, memberships);
  const config = buildTestConfig({ credentials: {}, maxRetries: 0 });
  delete config.llm.baseUrls;
  await settings.hydrateConfig(config);
  await settings.save({ provider: input.provider, model: MODEL, apiKey: PROVIDER_KEY, ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}) });
  return { config, settings: resolver, llm: settings, close: () => db.close() };
}

describe('OpenAI-compatible upstream: provider settings and vault credentials', () => {
  it('calls a custom OpenAI-compatible endpoint with the key the vault holds', async () => {
    const saved = await savedProviderConfig({ provider: 'custom', baseUrl: `${wire.url}/v1` });
    wire.answer({ fixture: 'chat-completion.json' });

    const result = await buildLlmRouter(saved.config).complete(ask({ provider: saved.config.llm.defaultProvider }));

    // Saving updates the running configuration, which the gateway's default provider reads.
    expect(saved.config.llm.defaultProvider).toBe('custom');
    expect(saved.llm.effectiveProvider()).toBe('custom');
    expect(result.content).toBe('Protocol fixture: not model output.');
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0]).toMatchObject({ method: 'POST', path: '/v1/chat/completions' });
    expect(wire.requests[0]?.headers['authorization']).toBe(`Bearer ${PROVIDER_KEY}`);
    // The key lives in the vault; settings hold only a reference to it.
    expect(await saved.settings.get('llm.customApiKey')).toMatch(/^vault:\/\//);
    saved.close();
  });

  it('calls the openai provider at OPENAI_BASE_URL with the vault key', async () => {
    vi.stubEnv('OPENAI_BASE_URL', wire.url);
    const saved = await savedProviderConfig({ provider: 'openai' });
    wire.answer({ fixture: 'chat-completion.json' });

    await buildLlmRouter(saved.config).complete(ask({ provider: 'openai' }));

    expect(wire.requests[0]).toMatchObject({ method: 'POST', path: '/v1/chat/completions' });
    expect(wire.requests[0]?.headers['authorization']).toBe(`Bearer ${PROVIDER_KEY}`);
    saved.close();
  });

  it('refuses the openai provider when no key is configured, before any request', async () => {
    vi.stubEnv('OPENAI_BASE_URL', wire.url);
    vi.stubEnv('OPENAI_API_KEY', '');
    const router = new LlmRouter(undefined, undefined, undefined, { retry: NO_RETRY });

    await expect(router.complete(ask({ provider: 'openai' }))).rejects.toMatchObject({ name: 'ProviderError', kind: 'configuration' });
    expect(wire.requests).toHaveLength(0);
  });
});

describe('OpenAI-compatible upstream: request shape', () => {
  it('sends the chat completions body: model, temperature, max_tokens and the messages', async () => {
    wire.answer({ fixture: 'chat-completion.json' });

    await customRouter({ allowUnpricedModels: true }).complete(ask({ model: 'fixture-model', temperature: 0.2, maxTokens: 64, prompt: 'hello' }));

    expect(wire.requests[0]?.headers['content-type']).toBe('application/json');
    expect(wire.requests[0]?.body).toEqual({
      model: 'fixture-model',
      temperature: 0.2,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hello' }],
    });
  });

  it('sends system instructions as a system message ahead of the conversation turns', async () => {
    wire.answer({ fixture: 'chat-completion.json' });

    await customRouter({ allowUnpricedModels: true }).complete(ask({
      model: 'fixture-model',
      system: 'Be terse.',
      turns: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }],
    }));

    expect(wire.requests[0]?.body).toMatchObject({
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
        { role: 'user', content: 'three' },
      ],
    });
  });

  it('omits temperature for models that reject sampling parameters', async () => {
    wire.answer({ fixture: 'chat-completion.json' });
    await customRouter().complete(ask({ temperature: 0.7 }));
    expect(wire.requests[0]?.body).not.toHaveProperty('temperature');
  });

  it('asks a stream to report usage', async () => {
    wire.answer({ fixture: 'chat-completion-stream.sse' });
    await collect(customRouter().stream(ask()));
    expect(wire.requests[0]?.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });
});

describe('OpenAI-compatible upstream: response parsing', () => {
  it('reads content, usage with cached tokens, stop reason and prices the call', async () => {
    wire.answer({ fixture: 'chat-completion.json' });

    const result = await customRouter().complete(ask());

    expect(result).toMatchObject({
      content: 'Protocol fixture: not model output.',
      promptTokens: 2000,
      completionTokens: 7,
      cacheReadTokens: 1536,
      stopReason: 'end_turn',
    });
    expect(result.costUsd).toBeCloseTo(computeCostUsd(MODEL, { inputTokens: 464, outputTokens: 7, cacheReadInputTokens: 1536 }) ?? Number.NaN, 12);
  });

  it('keeps a length stop so callers see the truncation', async () => {
    wire.answer({ fixture: 'chat-completion-length.json' });
    await expect(customRouter().complete(ask())).resolves.toMatchObject({ stopReason: 'max_tokens', content: 'Protocol fixture, cut' });
  });

  it('refuses a tool call answer to a plain-text request, reporting what was billed', async () => {
    wire.answer({ fixture: 'chat-completion-tool-calls.json' });
    const error = await customRouter().complete(ask()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'unexpected_output', billed: { promptTokens: 12, completionTokens: 9 } });
  });

  it('streams the deltas and ends with the usage chunk and finish reason', async () => {
    wire.answer({ fixture: 'chat-completion-stream.sse', pieces: 7 });

    const chunks = await collect(customRouter().stream(ask()));

    expect(chunks.map((chunk) => chunk.text).join('')).toBe('Protocol fixture.');
    expect(chunks.at(-1)).toEqual({ text: '', done: true, stopReason: 'end_turn', promptTokens: 2000, completionTokens: 3, cacheReadTokens: 1536 });
  });

  it('reports a stream that ends with neither finish_reason nor [DONE] as truncated', async () => {
    wire.answer({ fixture: 'chat-completion-stream-truncated.sse' });
    await expect(collect(customRouter().stream(ask()))).rejects.toMatchObject({ name: 'ProviderError', kind: 'truncated' });
  });

  it('raises an error object sent mid-stream as a typed server error after the delivered text', async () => {
    wire.answer({ fixture: 'chat-completion-stream-error.sse' });
    const seen: string[] = [];
    const error = await (async () => {
      for await (const chunk of customRouter().stream(ask())) seen.push(chunk.text);
    })().catch((caught: unknown) => caught);
    expect(seen).toEqual(['Protocol ']);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'server_error', retryable: true });
  });
});

describe('OpenAI-compatible upstream: error mapping', () => {
  it('maps a 401 to an auth error, never retried and without echoing the key', async () => {
    wire.answer({ fixture: 'error-401.json', status: 401 });
    const error = await customRouter({ retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 } }).complete(ask()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'auth', statusCode: 401, retryable: false });
    expect(String(error)).not.toContain(PROVIDER_KEY);
    expect(wire.requests).toHaveLength(1);
  });

  it('maps a 404 model_not_found to a client error, never retried', async () => {
    wire.answer({ fixture: 'error-404.json', status: 404 });
    await expect(customRouter({ retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 } }).complete(ask())).rejects.toMatchObject({ kind: 'client_error', statusCode: 404 });
    expect(wire.requests).toHaveLength(1);
  });

  it('retries a 429 after the retry-after delay, then answers', async () => {
    const sleeps: number[] = [];
    wire.answer({ fixture: 'error-429.json', status: 429, headers: { 'retry-after': '2' } });
    wire.answer({ fixture: 'chat-completion.json' });
    const router = customRouter({ retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 5_000, sleep: async (ms) => { sleeps.push(ms); } } });

    await expect(router.complete(ask())).resolves.toMatchObject({ content: 'Protocol fixture: not model output.' });
    expect(wire.requests).toHaveLength(2);
    expect(sleeps).toEqual([2_000]);
  });

  it('reports a 429 that outlasts the retries as rate limited', async () => {
    wire.answer({ fixture: 'error-429.json', status: 429 });
    await expect(customRouter().complete(ask())).rejects.toMatchObject({ kind: 'rate_limited', statusCode: 429 });
  });
});

describe('OpenAI-compatible upstream: outbound URL policy', () => {
  const closed = { allowPrivateNetworks: false };

  it.each([
    ['a loopback IP literal', (url: string) => url],
    ['localhost', (url: string) => url.replace('127.0.0.1', 'localhost')],
    ['a cloud metadata address', () => 'http://169.254.169.254'],
  ])('refuses a request-supplied base URL at %s before connecting', async (_label, target) => {
    const router = new LlmRouter(undefined, undefined, undefined, { retry: NO_RETRY, outboundPolicy: closed });

    const error = await router.complete(ask({ baseUrl: `${target(wire.url)}/v1`, apiKey: PROVIDER_KEY })).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: 'ProviderError', kind: 'configuration' });
    expect(String(error)).toContain('baseUrl refused');
    expect(wire.requests).toHaveLength(0);
  });

  it('refuses a request-supplied base URL for streams too', async () => {
    const router = new LlmRouter(undefined, undefined, undefined, { retry: NO_RETRY, outboundPolicy: closed });
    await expect(collect(router.stream(ask({ baseUrl: `${wire.url}/v1`, apiKey: PROVIDER_KEY })))).rejects.toMatchObject({ kind: 'configuration' });
    expect(wire.requests).toHaveLength(0);
  });

  it('does not follow a redirect, which could carry the provider key anywhere', async () => {
    const target = await startOpenAiWire();
    wire.answer({ status: 307, headers: { location: `${target.url}/v1/chat/completions` } });
    try {
      await expect(customRouter().complete(ask())).rejects.toMatchObject({ name: 'ProviderError', kind: 'network' });
      expect(target.requests).toHaveLength(0);
    } finally {
      await target.close();
    }
  });
});

describe('OpenAI-compatible upstream: timeouts and cancellation', () => {
  it('times out a provider that does not answer', async () => {
    wire.answer({ fixture: 'chat-completion.json', delayMs: 2_000 });
    await expect(customRouter({ timeoutMs: 50 }).complete(ask())).rejects.toMatchObject({ name: 'ProviderError', kind: 'timeout', retryable: true });
  });

  it('aborts the provider request when the caller cancels, closing the connection', async () => {
    wire.answer({ fixture: 'chat-completion.json', delayMs: 2_000 });
    const controller = new AbortController();
    const pending = customRouter().complete(ask({ signal: controller.signal })).catch((caught: unknown) => caught);
    const gone = wire.disconnected();
    await vi.waitFor(() => { expect(wire.requests).toHaveLength(1); });

    controller.abort();

    expect(await pending).toMatchObject({ name: 'ProviderError', kind: 'aborted', retryable: false });
    await gone;
  });

  it('aborts a stream mid-body when the caller cancels', async () => {
    wire.answer({ fixture: 'chat-completion-stream.sse', pieces: 6, pieceDelayMs: 200 });
    const controller = new AbortController();
    const seen: string[] = [];
    const error = await (async () => {
      for await (const chunk of customRouter().stream(ask({ signal: controller.signal }))) {
        seen.push(chunk.text);
        if (chunk.text) controller.abort();
      }
    })().catch((caught: unknown) => caught);
    expect(seen.join('')).toBe('Protocol ');
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'aborted' });
  });
});

describe('OpenAI-compatible upstream: provider probe', () => {
  it('probes a custom OpenAI-compatible endpoint with the models list and the bearer key', async () => {
    wire.answer({ fixture: 'models.json' });
    await expect(new LlmRouter().probe({ provider: 'custom', model: 'fixture-model', apiKey: PROVIDER_KEY, baseUrl: `${wire.url}/v1` }))
      .resolves.toMatchObject({ model: 'fixture-model' });
    expect(wire.requests[0]).toMatchObject({ method: 'GET', path: '/v1/models' });
    expect(wire.requests[0]?.headers['authorization']).toBe(`Bearer ${PROVIDER_KEY}`);
  });

  it('reports a rejected key from the probe', async () => {
    wire.answer({ fixture: 'error-401.json', status: 401 });
    await expect(new LlmRouter().probe({ provider: 'openai', model: 'fixture-model', apiKey: 'sk-wrong', baseUrl: wire.url }))
      .rejects.toMatchObject({ kind: 'auth', statusCode: 401 });
  });
});

describe('OpenAI-compatible gateway route over an OpenAI-compatible upstream', () => {
  async function gatewayApp() {
    const db = buildTestDb();
    const ledger = new SqliteCostLedger(db);
    const gateway = new Gateway({
      cache: new ResponseCache(),
      // The requested target only, so the upstream's own failures are what the route reports.
      fallback: new FallbackChain([{ provider: 'custom', model: MODEL }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: customRouter(),
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
    });
    const app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
    registerOpenAiGatewayRoutes(app, { gateway, defaultProvider: () => 'custom' });
    const close = async (): Promise<void> => { await app.close(); db.close(); };
    return { app, ledger, close };
  }

  it('answers a buffered chat completion from the upstream, booking its cost', async () => {
    const server = await gatewayApp();
    wire.answer({ fixture: 'chat-completion.json' });

    const response = await server.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      object: 'chat.completion',
      model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Protocol fixture: not model output.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2000, completion_tokens: 7, total_tokens: 2007 },
      promptsheon: { provider: 'custom', cache_hit: false, usage_estimated: false },
    });
    expect(wire.requests[0]?.body).toMatchObject({ messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }] });
    expect(server.ledger.todayUsed('org-1', 'openai-gateway')).toBeGreaterThan(0);
    await server.close();
  });

  it('relays an upstream stream as OpenAI SSE ending in [DONE]', async () => {
    const server = await gatewayApp();
    wire.answer({ fixture: 'chat-completion-stream.sse', pieces: 5 });

    const response = await server.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(response.statusCode).toBe(200);
    const events = response.body.split('\n\n').filter(Boolean);
    expect(events.at(-1)).toBe('data: [DONE]');
    const chunks = events.slice(0, -1).map((event) => JSON.parse(event.slice('data: '.length)) as { choices: Array<{ delta: { content?: string }; finish_reason: string | null }>; usage?: unknown });
    expect(chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content ?? '')).join('')).toBe('Protocol fixture.');
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 2000, completion_tokens: 3, total_tokens: 2003 } });
    expect(server.ledger.todayUsed('org-1', 'openai-gateway')).toBeGreaterThan(0);
    await server.close();
  });

  it('answers an upstream key rejection as a 502, not as the caller\'s 401', async () => {
    const server = await gatewayApp();
    wire.answer({ fixture: 'error-401.json', status: 401 });

    const response = await server.app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] } });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: { code: 'PROVIDER_AUTH_FAILED', message: expect.any(String), type: 'api_error', param: null } });
    await server.close();
  });
});
