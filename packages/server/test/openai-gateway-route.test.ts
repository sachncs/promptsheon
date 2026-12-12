import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider } from '@promptsheon/shared';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache, type GatewayStreamChunk } from '../src/llm/gateway.js';
import { LlmRouter } from '../src/llm/router.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { CostCapExceededError, SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { testOrgContext } from './helpers/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';

/** The recorded Claude exchanges this route replays were made with this output budget. */
const RECORDED_MAX_TOKENS = 1024;
const READY_PROMPT = 'Reply with the single word: ready';

/** Gateway stand-in for route-mapping checks: it echoes the request back with fixed content and never reaches a model. */
function gateway(content = 'gateway response') {
  return {
    complete: vi.fn<Gateway['complete']>(async (request) => ({
      content,
      provider: request.provider,
      model: request.model,
      promptTokens: 4,
      completionTokens: 3,
      costUsd: 0,
      stopReason: 'end_turn',
      cacheHit: false,
      latencyMs: 1,
      usageEstimated: false,
    })),
    stream: vi.fn<Gateway['stream']>(async function* (request) {
      yield { text: content.slice(0, 4), provider: request.provider, model: request.model, cacheHit: false };
      yield { text: content.slice(4), provider: request.provider, model: request.model, cacheHit: false };
      yield { text: '', provider: request.provider, model: request.model, cacheHit: false, done: true, stopReason: 'end_turn', promptTokens: 4, completionTokens: 3 };
    }),
  };
}

/** A Fastify app whose requests are authenticated for one organization. */
function orgApp() {
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
  return app;
}

function register(app: ReturnType<typeof Fastify>, gw: Pick<Gateway, 'complete' | 'stream'>, defaultProvider: LlmProvider = 'anthropic'): void {
  registerOpenAiGatewayRoutes(app, { gateway: gw, defaultProvider: () => defaultProvider });
}

interface StreamChunk {
  id: string;
  object: string;
  model: string;
  choices: Array<{ index: number; delta: { role?: string; content?: string }; finish_reason: string | null }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

/** Splits an SSE body into its `data:` payloads, checking the framing as it goes. */
function sseData(body: string): string[] {
  expect(body.endsWith('\n\n')).toBe(true);
  return body.split('\n\n').filter(Boolean).map((event) => {
    expect(event.startsWith('data: ')).toBe(true);
    return event.slice('data: '.length);
  });
}

function streamChunks(body: string): { chunks: StreamChunk[]; terminator: string | undefined } {
  const data = sseData(body);
  return { chunks: data.slice(0, -1).map((payload) => JSON.parse(payload) as StreamChunk), terminator: data.at(-1) };
}

const chat = (overrides: Record<string, unknown> = {}) => ({
  model: CLAUDE_MODEL_ID,
  provider: 'anthropic',
  messages: [{ role: 'user', content: 'hello' }],
  ...overrides,
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('OpenAI-compatible gateway route: request mapping', () => {
  it('maps chat messages to a validated gateway request', async () => {
    const app = orgApp();
    const gw = gateway();
    register(app, gw);

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat() });

    expect(response.statusCode).toBe(200);
    expect(gw.complete).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'hello', turns: [{ role: 'user', content: 'hello' }], model: CLAUDE_MODEL_ID, provider: 'anthropic', temperature: 1 }),
      expect.objectContaining({ actorId: 'unscoped', scopeId: 'org-1:unscoped', organizationId: 'org-1', capabilityId: 'openai-gateway' }),
    );
    expect(gw.complete.mock.calls[0]?.[0]).not.toHaveProperty('system');
  });

  it('sends system and developer messages as system instructions and keeps the conversation turns', async () => {
    const app = orgApp();
    const gw = gateway();
    register(app, gw);

    await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: chat({
        messages: [
          { role: 'system', content: 'Be terse.' },
          { role: 'developer', content: [{ type: 'text', text: 'Answer in English.' }] },
          { role: 'user', content: 'one' },
          { role: 'assistant', content: 'two' },
          { role: 'user', content: [{ type: 'text', text: 'th' }, { type: 'text', text: 'ree' }], name: 'sam' },
        ],
      }),
    });

    expect(gw.complete).toHaveBeenCalledWith(expect.objectContaining({
      system: 'Be terse.\n\nAnswer in English.',
      turns: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }],
    }), expect.anything());
  });

  it('routes a request that names no provider to the configured provider', async () => {
    const app = orgApp();
    const gw = gateway();
    register(app, gw, 'custom');

    await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { model: CLAUDE_MODEL_ID, messages: [{ role: 'user', content: 'hi' }] } });

    expect(gw.complete).toHaveBeenCalledWith(expect.objectContaining({ provider: 'custom' }), expect.anything());
  });

  it.each([
    ['max_tokens', { max_tokens: 64 }],
    ['max_completion_tokens', { max_completion_tokens: 64 }],
    ['both, when they agree', { max_tokens: 64, max_completion_tokens: 64 }],
  ])('passes %s through as the output budget', async (_label, budget) => {
    const app = orgApp();
    const gw = gateway();
    register(app, gw);
    await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat(budget) });
    expect(gw.complete).toHaveBeenCalledWith(expect.objectContaining({ maxTokens: 64 }), expect.anything());
  });

  it('accepts unsupported parameters at their neutral values, as OpenAI clients send them', async () => {
    const app = orgApp();
    const gw = gateway();
    register(app, gw);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: chat({ top_p: 1, frequency_penalty: 0, presence_penalty: 0, n: 1, stop: null, tools: [], tool_choice: 'none', logprobs: false, user: 'end-user-1', response_format: { type: 'text' }, temperature: null, max_tokens: null }),
    });

    expect(response.statusCode).toBe(200);
  });
});

describe('OpenAI-compatible gateway route: validation', () => {
  it.each([
    ['a missing messages list', { messages: undefined }, 'messages'],
    ['the retired simulated provider', { provider: 'simulated', model: 'promptsheon-simulator' }, 'provider'],
    ['top_p other than 1', { top_p: 0.5 }, 'top_p'],
    ['stop sequences', { stop: ['\n'] }, 'stop'],
    ['n other than 1', { n: 2 }, 'n'],
    ['tools', { tools: [{ type: 'function', function: { name: 'lookup' } }] }, 'tools'],
    ['a tool message', { messages: [{ role: 'tool', content: 'x', tool_call_id: 'call_1' }] }, 'messages.0.role'],
    ['an image part', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }, 'messages.0.content'],
    ['only system messages', { messages: [{ role: 'system', content: 'x' }] }, 'messages'],
    ['an unknown parameter', { seed: 7 }, undefined],
    ['disagreeing output budgets', { max_tokens: 10, max_completion_tokens: 20 }, 'max_tokens'],
    ['a temperature above 2', { temperature: 3 }, 'temperature'],
  ])('refuses %s with an OpenAI-style 422 before invoking the gateway', async (_label, overrides, param) => {
    const app = orgApp();
    const gw = gateway();
    register(app, gw);

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat(overrides) });

    expect(response.statusCode).toBe(422);
    const body = response.json() as { error: { code: string; message: string; type: string; param: string | null } };
    expect(body.error).toMatchObject({ code: 'VALIDATION_ERROR', type: 'invalid_request_error', message: expect.any(String) });
    if (param !== undefined) expect(body.error.param).toBe(param);
    expect(gw.complete).not.toHaveBeenCalled();
    expect(gw.stream).not.toHaveBeenCalled();
  });

  it('answers 401 NO_ORG_CONTEXT to a caller with no organization', async () => {
    const app = Fastify();
    const gw = gateway();
    register(app, gw);
    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat() });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'NO_ORG_CONTEXT' } });
    expect(gw.complete).not.toHaveBeenCalled();
  });
});

describe('OpenAI-compatible gateway route: responses', () => {
  it('answers in the chat.completion format with usage', async () => {
    const app = orgApp();
    register(app, gateway());

    const body = (await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat() })).json() as Record<string, unknown>;

    expect(body).toMatchObject({
      id: expect.stringMatching(/^chatcmpl-/),
      object: 'chat.completion',
      created: expect.any(Number),
      model: CLAUDE_MODEL_ID,
      choices: [{ index: 0, message: { role: 'assistant', content: 'gateway response', refusal: null }, logprobs: null, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      promptsheon: { provider: 'anthropic', cache_hit: false, usage_estimated: false },
    });
  });

  it('streams OpenAI SSE: a role chunk, content deltas, a finish chunk, usage on request, then [DONE]', async () => {
    const app = orgApp();
    const gw = gateway('streamed');
    register(app, gw);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: chat({ stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.headers['cache-control']).toBe('no-cache');
    const { chunks, terminator } = streamChunks(response.body);
    expect(terminator).toBe('[DONE]');
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1);
    expect(chunks.every((chunk) => chunk.object === 'chat.completion.chunk' && chunk.model === CLAUDE_MODEL_ID)).toBe(true);
    expect(chunks[0]?.choices[0]?.delta).toEqual({ role: 'assistant', content: 'stre' });
    expect(chunks[1]?.choices[0]?.delta).toEqual({ content: 'amed' });
    expect(chunks[2]?.choices[0]).toMatchObject({ delta: {}, finish_reason: 'stop' });
    expect(chunks[3]).toMatchObject({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } });
    expect(chunks).toHaveLength(4);
    expect(gw.stream).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'hello', stream: true }), expect.objectContaining({ actorId: 'unscoped' }));
  });

  it('sends no usage chunk unless it was asked for', async () => {
    const app = orgApp();
    register(app, gateway());
    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat({ stream: true }) });
    const { chunks } = streamChunks(response.body);
    expect(chunks.some((chunk) => chunk.usage !== undefined)).toBe(false);
  });

  it('lists the models the gateway will serve', async () => {
    const app = orgApp();
    register(app, gateway());
    const response = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ object: 'list', data: [{ id: CLAUDE_MODEL_ID, object: 'model', created: expect.any(Number), owned_by: 'promptsheon' }] });
  });
});

describe('OpenAI-compatible gateway finish_reason', () => {
  const stopCases = [
    ['max_tokens', 'length'],
    ['refusal', 'content_filter'],
    ['content_filter', 'content_filter'],
    ['end_turn', 'stop'],
  ] as const;

  it.each(stopCases)('maps stop reason %s to finish_reason %s', async (stopReason, finishReason) => {
    const app = orgApp();
    const gw = {
      complete: vi.fn<Gateway['complete']>(async () => ({ content: 'x', provider: 'anthropic', model: 'm', promptTokens: 1, completionTokens: 1, costUsd: 0, stopReason, cacheHit: false, latencyMs: 1, usageEstimated: false })),
      stream: vi.fn<Gateway['stream']>(async function* () {
        yield { text: 'x', provider: 'anthropic', model: 'm', cacheHit: false, stopReason, done: true };
      }),
    };
    register(app, gw);
    const payload = { model: 'm', provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }] };

    const plain = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
    expect(plain.json().choices[0].finish_reason).toBe(finishReason);

    const streamed = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...payload, stream: true } });
    expect(streamed.body).toContain(`"finish_reason":"${finishReason}"`);
  });

  it('answers a provider refusal as an empty content_filter completion, as OpenAI does', async () => {
    const app = orgApp();
    const gw = gateway();
    gw.complete.mockRejectedValueOnce(new ProviderError({ provider: 'anthropic', kind: 'refusal', message: 'declined', billed: { costUsd: 0.001, promptTokens: 9, completionTokens: 2 } }));
    register(app, gw);

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat() });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      choices: [{ message: { content: '' }, finish_reason: 'content_filter' }],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    });
  });
});

describe('OpenAI-compatible gateway route: failures', () => {
  const failures = [
    ['a cost-cap refusal', new CostCapExceededError('org daily cap'), 402, 'COST_CAP_EXCEEDED', 'insufficient_quota'],
    ['a provider rate limit', new ProviderError({ provider: 'openai', kind: 'rate_limited', message: 'slow', statusCode: 429 }), 429, 'RATE_LIMITED', 'rate_limit_error'],
    ['the gateway rate limit', Object.assign(new Error('rate limit exceeded'), { statusCode: 429 }), 429, 'RATE_LIMITED', 'rate_limit_error'],
    ['a missing provider key', new ProviderError({ provider: 'openai', kind: 'configuration', message: 'OpenAI API key missing' }), 400, 'PROVIDER_NOT_CONFIGURED', 'invalid_request_error'],
    ['an upstream key rejection', new ProviderError({ provider: 'openai', kind: 'auth', message: 'bad key', statusCode: 401 }), 502, 'PROVIDER_AUTH_FAILED', 'api_error'],
    ['an upstream request rejection', new ProviderError({ provider: 'openai', kind: 'client_error', message: 'no model', statusCode: 404 }), 400, 'PROVIDER_REJECTED_REQUEST', 'invalid_request_error'],
    ['an upstream outage', new ProviderError({ provider: 'openai', kind: 'overloaded', message: 'busy', statusCode: 529 }), 502, 'PROVIDER_ERROR', 'api_error'],
  ] as const;

  it.each(failures)('answers %s with a JSON error, buffered or before a stream starts', async (_label, error, status, code, type) => {
    const app = orgApp();
    const gw = {
      complete: vi.fn<Gateway['complete']>(async () => { throw error; }),
      // Fails before its first chunk, as a refused stream does.
      stream: vi.fn<Gateway['stream']>(async function* () { throw error; }),
    };
    register(app, gw);

    for (const stream of [false, true]) {
      const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat({ stream }) });
      expect(response.statusCode).toBe(status);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.json()).toEqual({ error: { code, message: expect.any(String), type, param: null } });
    }
  });

  it('reports the configuration problem itself, which the router builds without provider output', async () => {
    const app = orgApp();
    const gw = gateway();
    gw.complete.mockRejectedValueOnce(new ProviderError({ provider: 'openai', kind: 'configuration', message: 'OpenAI API key missing' }));
    register(app, gw);
    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat() });
    expect(response.json()).toMatchObject({ error: { message: 'OpenAI API key missing' } });
  });

  it('ends a stream that fails after its first chunk with an error event and no [DONE]', async () => {
    const app = orgApp();
    const gw = gateway();
    gw.stream.mockImplementation(async function* (request) {
      yield { text: 'part', provider: request.provider, model: request.model, cacheHit: false };
      throw new ProviderError({ provider: 'anthropic', kind: 'overloaded', message: 'busy', statusCode: 529 });
    });
    register(app, gw);

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: chat({ stream: true }) });

    expect(response.statusCode).toBe(200);
    const data = sseData(response.body);
    expect(data).not.toContain('[DONE]');
    expect(JSON.parse(data[0] ?? '')).toMatchObject({ choices: [{ delta: { content: 'part' } }] });
    expect(JSON.parse(data.at(-1) ?? '')).toEqual({ error: { code: 'PROVIDER_ERROR', message: 'The provider request failed.', type: 'api_error', param: null } });
  });

  it('aborts the gateway call when the client disconnects mid-stream', async () => {
    const app = orgApp();
    let seenSignal: AbortSignal | undefined;
    const aborted = new Promise<void>((resolve) => {
      const gw = gateway();
      gw.stream.mockImplementation(async function* (request): AsyncGenerator<GatewayStreamChunk> {
        seenSignal = request.signal;
        yield { text: 'first', provider: request.provider, model: request.model, cacheHit: false };
        await new Promise<void>((settled) => { request.signal?.addEventListener('abort', () => { resolve(); settled(); }); });
        throw new ProviderError({ provider: 'anthropic', kind: 'aborted', message: 'cancelled' });
      });
      register(app, gw);
    });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    try {
      const response = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chat({ stream: true })),
        signal: controller.signal,
      });
      const reader = response.body?.getReader();
      await reader?.read();
      controller.abort();
      await aborted;
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('OpenAI-compatible gateway route through the real gateway and Claude', () => {
  /** The production gateway and router; Claude answers from the run-wide recorded exchanges. */
  function claudeApp() {
    const db = buildTestDb();
    const ledger = new SqliteCostLedger(db);
    const real = new Gateway({
      cache: new ResponseCache(),
      fallback: new FallbackChain([{ provider: 'anthropic', model: CLAUDE_MODEL_ID }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: new LlmRouter({ anthropicApiKey: 'replayed' }),
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
    });
    const app = orgApp();
    register(app, real);
    const close = async (): Promise<void> => { await app.close(); db.close(); };
    return { app, ledger, close };
  }

  it('answers a chat completion, booking its cost', async () => {
    const server = claudeApp();

    const response = await server.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: CLAUDE_MODEL_ID, max_tokens: RECORDED_MAX_TOKENS, messages: [{ role: 'user', content: READY_PROMPT }] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      object: 'chat.completion',
      model: CLAUDE_MODEL_ID,
      choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 },
      promptsheon: { provider: 'anthropic', usage_estimated: false },
    });
    expect(server.ledger.todayUsed('org-1', 'openai-gateway')).toBeGreaterThan(0);
    await server.close();
  });

  it('streams a chat completion as OpenAI SSE, with usage and the [DONE] terminator, booking its cost', async () => {
    const server = claudeApp();

    const response = await server.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: CLAUDE_MODEL_ID, max_tokens: RECORDED_MAX_TOKENS, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: READY_PROMPT }] },
    });

    expect(response.statusCode).toBe(200);
    const { chunks, terminator } = streamChunks(response.body);
    expect(terminator).toBe('[DONE]');
    expect(chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content ?? '')).join('')).toBe('ready');
    expect(chunks.at(-2)?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 } });
    expect(server.ledger.todayUsed('org-1', 'openai-gateway')).toBeGreaterThan(0);
    await server.close();
  });

  it('sends system instructions in the Messages API system slot and keeps the turns', async () => {
    // A private endpoint with no recordings: the request it receives is the assertion, and its 501 reply is never model output.
    const replay = await startClaude('openai-gateway-unrecorded');
    vi.stubEnv('ANTHROPIC_BASE_URL', replay.url);
    const db = buildTestDb();
    const app = orgApp();
    register(app, new Gateway({
      cache: new ResponseCache(),
      fallback: new FallbackChain([{ provider: 'anthropic', model: CLAUDE_MODEL_ID }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: new LlmRouter({ anthropicApiKey: 'replayed' }, undefined, undefined, { retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } }),
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) }),
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: CLAUDE_MODEL_ID, max_tokens: 16, messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] },
    });

    expect(response.statusCode).toBe(502);
    expect(replay.requests[0]?.body).toEqual({
      model: CLAUDE_MODEL_ID,
      max_tokens: 16,
      system: 'Be terse.',
      messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
    });
    await app.close();
    await replay.close();
    db.close();
  });
});
