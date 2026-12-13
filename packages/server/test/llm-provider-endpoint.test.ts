import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Message, TextBlock } from '@strands-agents/sdk';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import { createModel } from '../src/agents/model.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { endpointKind, endpointProtocol, isAnthropicStyleEndpoint, isAzureOpenAiEndpoint, openAiKeyHeader, sdkEndpoint } from '../src/llm/provider-endpoint.js';
import { LlmRouter, type LlmCompleteRequest } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';

/**
 * Every call goes to a local fake provider that records the path, query and
 * headers it was sent; a base URL on an Azure host is answered by the fetch
 * spy instead, so no real host is reached.
 */

const KEY = 'test-key';
const MODEL = 'test-model';
const AZURE_QUERY = 'api-version=2024-10-21';
const AZURE_HOST_BASE = 'https://contoso.openai.azure.com/openai/deployments/d1';

interface Recorded {
  url: string;
  headers: IncomingHttpHeaders;
}

let server: Server;
let origin: string;
const recorded: Recorded[] = [];
/** Headers of calls the fetch spy answered for Azure hosts, by URL. */
const intercepted: Array<{ url: string; headers: Headers }> = [];

function sse(res: ServerResponse, events: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end('data: [DONE]\n\n');
}

/** Answers in the wire format the path asks for, streaming when the body says so. */
function answer(req: IncomingMessage, res: ServerResponse): void {
  let raw = '';
  req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
  req.on('end', () => {
    recorded.push({ url: req.url ?? '', headers: req.headers });
    const path = (req.url ?? '').split('?')[0] ?? '';
    const body = raw ? JSON.parse(raw) as { stream?: boolean } : {};
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [] }));
    } else if (path.endsWith('/messages') && body.stream) {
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
    } else if (path.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 },
      }));
    } else if (body.stream) {
      sse(res, [
        { id: 'c1', object: 'chat.completion.chunk', created: 0, model: MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] },
        { id: 'c1', object: 'chat.completion.chunk', created: 0, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
      ]);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 },
      }));
    }
  });
}

beforeAll(async () => {
  server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => {
  recorded.length = 0;
  intercepted.length = 0;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.hostname.endsWith('.azure.com')) return realFetch(input, init);
    intercepted.push({ url: url.href, headers: new Headers(init?.headers) });
    const json = url.pathname.endsWith('/models')
      ? { data: [] }
      : { choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
    return Promise.resolve(new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } }));
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const router = (): LlmRouter => new LlmRouter(undefined, undefined, undefined, { allowUnpricedModels: true });
const request = (provider: string, baseUrl: string): LlmCompleteRequest => ({ prompt: 'ping', model: MODEL, temperature: 0, provider, baseUrl, apiKey: KEY });
const azureBase = (): string => `${origin}/openai/deployments/d1?${AZURE_QUERY}`;

/** The key headers of every recorded call: which of `api-key` and `authorization` it carried. */
const keyHeaders = (): Array<{ apiKey: string | undefined; authorization: string | undefined }> =>
  recorded.map(({ headers }) => ({ apiKey: headers['api-key'] as string | undefined, authorization: headers.authorization }));

describe('endpoint classification', () => {
  it.each([
    ['an Azure OpenAI resource host', 'https://contoso.openai.azure.com', true],
    ['an Azure OpenAI v1 API root', 'https://contoso.openai.azure.com/openai/v1?api-version=preview', true],
    ['a Cognitive Services resource host', 'https://contoso.cognitiveservices.azure.com/openai/deployments/d1', true],
    ['an AI Foundry resource host', 'https://contoso.services.ai.azure.com/models', true],
    ['an Azure deployment path behind a gateway', 'https://apim.example.com/openai/deployments/d1?api-version=1', true],
    ['an Azure deployment path with a trailing slash', 'https://apim.example.com/openai/deployments/d1/', true],
    ['an Azure deployment path in another case', 'https://apim.example.com/OpenAI/Deployments/d1', true],
    ['an Azure resource whose name mentions Anthropic', 'https://anthropic-prod.openai.azure.com', true],
    ['an Azure resource whose name mentions MiniMax', 'https://minimax.cognitiveservices.azure.com/openai/deployments/d1', true],
    ['an Azure deployment behind a gateway whose name mentions Anthropic', 'https://anthropic-gw.example.com/openai/deployments/d1', true],
    ['Claude on AI Foundry, which speaks the Anthropic protocol', 'https://contoso.services.ai.azure.com/anthropic', false],
    ['OpenAI itself', 'https://api.openai.com/v1', false],
    ['a host that only contains an Azure name', 'https://contoso.openai.azure.com.evil.example', false],
    ['an Azure name in the query only', 'https://proxy.example.com/v1?upstream=contoso.openai.azure.com', false],
    ['a deployment path in the query only', 'https://proxy.example.com/v1?path=/openai/deployments/d1', false],
    ['a string that is not a URL', 'not a url', false],
  ])('recognises %s as Azure OpenAI: %s', (_name, baseUrl, expected) => {
    expect(isAzureOpenAiEndpoint(baseUrl)).toBe(expected);
  });

  it.each([
    ['an Anthropic host', 'https://api.anthropic.com', true],
    ['a MiniMax host', 'https://api.minimax.io', true],
    ['an /anthropic path', 'https://litellm.example.com/anthropic?team=a', true],
    ['Anthropic named only in the query', 'https://proxy.example.com/v1?team=anthropic', false],
    ['MiniMax named only in the fragment', 'https://proxy.example.com/v1#minimax', false],
    ['a string that is not a URL', 'anthropic', false],
    ['an Azure resource whose name mentions Anthropic', 'https://anthropic-prod.openai.azure.com', false],
  ])('recognises %s as Anthropic-style: %s', (_name, baseUrl, expected) => {
    expect(isAnthropicStyleEndpoint(baseUrl)).toBe(expected);
  });

  it.each([
    ['https://contoso.openai.azure.com/openai/deployments/d1', 'azure-openai', 'openai'],
    ['https://contoso.services.ai.azure.com/anthropic', 'anthropic', 'anthropic'],
    ['https://litellm.example.com/anthropic', 'anthropic', 'anthropic'],
    ['https://gw.example.com/v1', 'openai', 'openai'],
  ] as const)('classifies %s as %s, speaking the %s protocol', (baseUrl, kind, protocol) => {
    expect(endpointKind(baseUrl)).toBe(kind);
    expect(endpointProtocol(baseUrl)).toBe(protocol);
  });

  it('sends a key as api-key to Azure OpenAI and as a bearer token elsewhere', () => {
    expect(openAiKeyHeader(KEY, AZURE_HOST_BASE)).toEqual({ 'api-key': KEY });
    expect(openAiKeyHeader(KEY, 'https://api.openai.com')).toEqual({ Authorization: `Bearer ${KEY}` });
  });
});

describe('base URLs split for an SDK client', () => {
  it.each([
    ['an OpenAI API root, as given', 'https://h.example.com/v1', 'openai', { baseURL: 'https://h.example.com/v1' }],
    ['an OpenAI host, given /v1 as the router does', 'https://h.example.com/', 'openai', { baseURL: 'https://h.example.com/v1' }],
    ['an Azure deployment, its api-version moved to defaultQuery', `https://h.example.com/openai/deployments/d1?${AZURE_QUERY}`, 'openai', { baseURL: 'https://h.example.com/openai/deployments/d1', defaultQuery: { 'api-version': '2024-10-21' } }],
    ['an Azure deployment in another case, with no /v1', 'https://h.example.com/OpenAI/Deployments/d1/', 'openai', { baseURL: 'https://h.example.com/OpenAI/Deployments/d1' }],
    ['several parameters', 'https://h.example.com/p?a=1&b=2', 'openai', { baseURL: 'https://h.example.com/p/v1', defaultQuery: { a: '1', b: '2' } }],
    ['a fragment, which is dropped', 'https://h.example.com/p/v1?a=1#secret', 'openai', { baseURL: 'https://h.example.com/p/v1', defaultQuery: { a: '1' } }],
    ['an empty query', 'https://h.example.com/p/v1?', 'openai', { baseURL: 'https://h.example.com/p/v1' }],
    ['an Anthropic host, as given', 'https://h.example.com', 'anthropic', { baseURL: 'https://h.example.com' }],
    ['an Anthropic API root ending in /v1, which the SDK adds', 'https://h.example.com/anthropic/v1/?a=1', 'anthropic', { baseURL: 'https://h.example.com/anthropic', defaultQuery: { a: '1' } }],
  ] as const)('splits %s', (_name, baseUrl, protocol, expected) => {
    expect(sdkEndpoint(baseUrl, protocol)).toEqual(expected);
  });

  it('refuses a base that is not a URL', () => {
    expect(() => sdkEndpoint('not a url', 'openai')).toThrow(/not a valid URL/);
  });
});

describe('the key header the router sends', () => {
  it.each([
    ['a custom Azure deployment', 'custom', () => azureBase(), { apiKey: KEY, authorization: undefined }],
    ['an OpenAI base that is an Azure deployment', 'openai', () => azureBase(), { apiKey: KEY, authorization: undefined }],
    ['a custom OpenAI-compatible proxy', 'custom', () => `${origin}/proxy?team=a`, { apiKey: undefined, authorization: `Bearer ${KEY}` }],
    ['an OpenAI base', 'openai', () => `${origin}/oa`, { apiKey: undefined, authorization: `Bearer ${KEY}` }],
  ])('completes, streams and probes %s with the right key header', async (_name, provider, base, expected) => {
    await router().complete(request(provider, base()));
    for await (const chunk of router().stream(request(provider, base()))) void chunk;
    await router().probe({ provider: provider as 'custom' | 'openai', model: MODEL, apiKey: KEY, baseUrl: base() });

    expect(keyHeaders()).toEqual([expected, expected, expected]);
  });

  it('sends api-key to an Azure OpenAI host, for completions and connection tests', async () => {
    await router().complete(request('custom', `${AZURE_HOST_BASE}?${AZURE_QUERY}`));
    await router().probe({ provider: 'custom', model: MODEL, apiKey: KEY, baseUrl: `${AZURE_HOST_BASE}?${AZURE_QUERY}` });

    expect(intercepted.map(({ url }) => url)).toEqual([
      `${AZURE_HOST_BASE}/chat/completions?${AZURE_QUERY}`,
      `https://contoso.openai.azure.com/openai/models?${AZURE_QUERY}`,
    ]);
    for (const { headers } of intercepted) {
      expect(headers.get('api-key')).toBe(KEY);
      expect(headers.get('authorization')).toBeNull();
    }
  });

  it('keeps the OpenAI protocol for a custom endpoint whose query alone mentions Anthropic', async () => {
    await router().complete(request('custom', `${origin}/proxy?team=anthropic`));
    await router().probe({ provider: 'custom', model: MODEL, apiKey: KEY, baseUrl: `${origin}/proxy?team=anthropic` });

    expect(recorded.map(({ url }) => url)).toEqual(['/proxy/v1/chat/completions?team=anthropic', '/proxy/v1/models?team=anthropic']);
    expect(recorded.map(({ headers }) => headers['x-api-key'])).toEqual([undefined, undefined]);
  });

  it('treats an Azure deployment path in any case as Azure: no /v1, models under its /openai root', async () => {
    const base = `${origin}/OpenAI/Deployments/d1?${AZURE_QUERY}`;
    await router().complete(request('custom', base));
    await router().probe({ provider: 'custom', model: MODEL, apiKey: KEY, baseUrl: base });

    expect(recorded.map(({ url }) => url)).toEqual([`/OpenAI/Deployments/d1/chat/completions?${AZURE_QUERY}`, `/OpenAI/models?${AZURE_QUERY}`]);
    expect(keyHeaders()).toEqual([{ apiKey: KEY, authorization: undefined }, { apiKey: KEY, authorization: undefined }]);
  });
});

describe('the gateway upstream on a configured Azure deployment', () => {
  it('sends buffered and streamed calls with the key as api-key', async () => {
    const db = buildTestDb();
    const configured = new LlmRouter(undefined, undefined, undefined, {
      allowUnpricedModels: true,
      configured: () => ({ credentials: { customApiKey: KEY }, baseUrls: { custom: azureBase() } }),
    });
    const gateway = new Gateway({
      cache: new ResponseCache(),
      fallback: new FallbackChain([{ provider: 'custom', model: MODEL }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: configured,
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) }, { allowUnpricedModels: true }),
    });
    const billed = { actorId: 'u1', organizationId: 'org-1', capabilityId: 'gateway' };
    try {
      await expect(gateway.complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'custom' }, billed)).resolves.toMatchObject({ content: 'pong' });
      for await (const chunk of gateway.stream({ prompt: 'pong', model: MODEL, temperature: 0, provider: 'custom' }, billed)) void chunk;
    } finally {
      db.close();
    }

    expect(recorded.map(({ url }) => url)).toEqual([`/openai/deployments/d1/chat/completions?${AZURE_QUERY}`, `/openai/deployments/d1/chat/completions?${AZURE_QUERY}`]);
    expect(keyHeaders()).toEqual([{ apiKey: KEY, authorization: undefined }, { apiKey: KEY, authorization: undefined }]);
  });
});

/** Config on `provider` with `baseUrl` as that provider's own, and every key set to {@link KEY}. */
function configFor(provider: 'anthropic' | 'openai' | 'custom', baseUrl: string): AppConfig {
  return buildTestConfig({
    defaultProvider: provider,
    defaultModel: MODEL,
    baseUrls: { [provider]: baseUrl },
    credentials: { anthropicApiKey: KEY, openaiApiKey: KEY, customApiKey: KEY },
  });
}

async function streamText(model: ReturnType<typeof createModel>): Promise<void> {
  for await (const event of model.stream([new Message({ role: 'user', content: [new TextBlock('ping')] })])) void event;
}

describe('agent models on a base URL with a query', () => {
  it.each([
    ['custom', 'an Azure deployment'],
    ['openai', 'an Azure deployment'],
  ] as const)('sends a %s model on %s to its chat completions with the api-version kept and the key as api-key', async (provider, _base) => {
    const model = createModel(configFor(provider, azureBase()));
    expect(model).toBeInstanceOf(OpenAIModel);

    await streamText(model);

    expect(recorded.map(({ url }) => url)).toEqual([`/openai/deployments/d1/chat/completions?${AZURE_QUERY}`]);
    expect(keyHeaders()).toEqual([{ apiKey: KEY, authorization: undefined }]);
  });

  it('sends an OpenAI model on a proxy with a query to its path, query kept, with a bearer key', async () => {
    const model = createModel(configFor('openai', `${origin}/oa/v1?team=a`));

    await streamText(model).catch(() => undefined);

    expect(recorded.map(({ url }) => url)).toEqual(['/oa/v1/chat/completions?team=a']);
    expect(keyHeaders()).toEqual([{ apiKey: undefined, authorization: `Bearer ${KEY}` }]);
  });

  it.each([
    ['anthropic', '/an?team=a', '/an/v1/messages?team=a'],
    ['custom', '/anthropic?team=a#frag', '/anthropic/v1/messages?team=a'],
    ['anthropic', '/an/v1?team=a', '/an/v1/messages?team=a'],
    ['custom', '/anthropic/v1/', '/anthropic/v1/messages'],
  ] as const)('sends a %s model to its messages path with the query kept', async (provider, base, expected) => {
    const model = createModel(configFor(provider, `${origin}${base}`));
    expect(model).toBeInstanceOf(AnthropicModel);

    await streamText(model);

    expect(recorded.map(({ url }) => url)).toEqual([expected]);
  });
});

/** What the fake provider was sent: the path and query, and every header that can carry a key. */
const sent = (): Array<{ url: string; apiKey: unknown; authorization: unknown; xApiKey: unknown }> =>
  recorded.map(({ url, headers }) => ({ url, apiKey: headers['api-key'], authorization: headers.authorization, xApiKey: headers['x-api-key'] }));

/** Environment keys of the server's own accounts, which must never reach a custom endpoint. */
const ENV_KEYS = { ANTHROPIC_API_KEY: 'sk-ant-env-key', OPENAI_API_KEY: 'sk-openai-env-key' } as const;

describe('a custom model with no custom key', () => {
  beforeEach(() => { for (const [name, value] of Object.entries(ENV_KEYS)) vi.stubEnv(name, value); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['an Anthropic-style endpoint', () => `${origin}/anthropic`],
    ['an OpenAI-compatible endpoint', () => `${origin}/proxy`],
    ['an Azure deployment', () => azureBase()],
  ])('is refused on %s, as the router refuses it, so no environment key is sent', async (_name, base) => {
    const config = configFor('custom', base());
    const keyless = { ...config, llm: { ...config.llm, credentials: { anthropicApiKey: KEY, openaiApiKey: KEY } } };

    expect(() => createModel(keyless)).toThrow(/requires llm.credentials.customApiKey/);
    await expect(router().complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'custom', baseUrl: base() })).rejects.toMatchObject({ kind: 'configuration' });
    expect(recorded).toEqual([]);
  });

  it('sends only the custom key to an Anthropic-style endpoint, with the environment keys set', async () => {
    await streamText(createModel(configFor('custom', `${origin}/anthropic`)));

    expect(sent()).toEqual([{ url: '/anthropic/v1/messages', apiKey: undefined, authorization: undefined, xApiKey: KEY }]);
  });
});

describe('agent models and the router on the same custom endpoint', () => {
  it.each([
    ['an OpenAI-compatible proxy with a query', () => `${origin}/proxy?team=a`],
    ['an OpenAI-compatible API root ending in /v1', () => `${origin}/gw/v1`],
    ['an Anthropic-style endpoint ending in /v1', () => `${origin}/anthropic/v1`],
    ['an Azure deployment', () => azureBase()],
  ])('call %s at the same URL with the same key header', async (_name, base) => {
    await router().complete(request('custom', base()));
    const routed = sent();
    recorded.length = 0;

    await streamText(createModel(configFor('custom', base())));

    expect(sent()).toEqual(routed);
  });

  it('builds an OpenAI chat model, not an Anthropic one, for an endpoint that is neither Azure nor Anthropic-style', () => {
    const model = createModel(configFor('custom', `${origin}/proxy`));
    expect(model).toBeInstanceOf(OpenAIModel);
    expect(model).not.toBeInstanceOf(AnthropicModel);
  });
});

describe('agent models on a base URL from the provider environment variable', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  /** Config on `provider` with no configured base, so the provider's own variable is the base. */
  function withoutBase(provider: 'anthropic' | 'openai'): AppConfig {
    const { baseUrls: _replay, ...llm } = configFor(provider, origin).llm;
    return { ...configFor(provider, origin), llm };
  }

  it('detects an Azure deployment set only through OPENAI_BASE_URL', async () => {
    vi.stubEnv('OPENAI_BASE_URL', azureBase());
    const model = createModel(withoutBase('openai'));

    await streamText(model);

    expect(sent()).toEqual([{ url: `/openai/deployments/d1/chat/completions?${AZURE_QUERY}`, apiKey: KEY, authorization: undefined, xApiKey: undefined }]);
  });

  it('calls an ANTHROPIC_BASE_URL ending in /v1 without a second /v1', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', `${origin}/an/v1`);

    await streamText(createModel(withoutBase('anthropic')));

    expect(recorded.map(({ url }) => url)).toEqual(['/an/v1/messages']);
  });
});
