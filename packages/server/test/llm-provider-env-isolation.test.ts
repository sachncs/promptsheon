import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Message, TextBlock } from '@strands-agents/sdk';
import type { AppConfig } from '@promptsheon/shared';
import { createModel } from '../src/agents/model.js';
import { LlmRouter } from '../src/llm/router.js';
import { buildTestConfig } from './helpers/config.js';

/*
 * A vendor's account settings in the environment reach only that vendor's
 * endpoints. Both SDKs read some of them by themselves, whatever host a
 * client calls: the Anthropic SDK adds the headers of ANTHROPIC_CUSTOM_HEADERS
 * to every request, and the OpenAI SDK those of OPENAI_CUSTOM_HEADERS, an
 * OpenAI-Organization and OpenAI-Project header from OPENAI_ORG_ID and
 * OPENAI_PROJECT_ID. OPENAI_ADMIN_KEY is set too, to show it never goes out
 * on a model call. A local fake host records every request; a base on an Azure host
 * is answered by a fetch spy, so no real host is reached.
 */

const MODEL = 'test-model';
const CUSTOM_KEY = 'sk-custom-own';
const VENDOR_KEYS = { anthropic: 'sk-ant-stored', openai: 'sk-openai-stored' } as const;

/** Environment values of the server's own vendor accounts, none of which a custom endpoint may receive. */
const VENDOR_ENV = {
  ANTHROPIC_API_KEY: 'sk-ant-env',
  OPENAI_API_KEY: 'sk-openai-env',
  ANTHROPIC_CUSTOM_HEADERS: 'anthropic-beta: env-beta-2026\nX-Ant-Account: ant-account-env\nX-Api-Key: sk-ant-header-env\nanthropic-version: 2023-06-01',
  OPENAI_CUSTOM_HEADERS: 'X-OpenAI-Account: oa-account-env\nAuthorization: Bearer sk-oa-header-env',
  OPENAI_ORG_ID: 'org-env',
  OPENAI_PROJECT_ID: 'proj-env',
  OPENAI_ADMIN_KEY: 'sk-admin-env',
} as const;

/** Every vendor value above that names an account or carries a key, to look for in what a custom endpoint was sent. */
const VENDOR_VALUES = [
  ...Object.values(VENDOR_KEYS), 'sk-ant-env', 'sk-openai-env', 'env-beta-2026', 'ant-account-env', 'sk-ant-header-env',
  'oa-account-env', 'sk-oa-header-env', 'org-env', 'proj-env', 'sk-admin-env',
];

interface Recorded {
  url: string;
  headers: IncomingHttpHeaders;
}

let server: Server;
let origin: string;
const recorded: Recorded[] = [];

const ANTHROPIC_EVENTS = [
  { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
];
const OPENAI_CHUNKS = [
  { id: 'c1', object: 'chat.completion.chunk', created: 0, model: MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] },
  { id: 'c1', object: 'chat.completion.chunk', created: 0, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
];

/** The body a fake provider answers `path` with, streamed or not, in the protocol the path names. */
function reply(path: string, stream: boolean): { contentType: string; body: string } {
  const messages = path.endsWith('/messages');
  if (!stream) {
    const json = messages
      ? { content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } }
      : { choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
    return { contentType: 'application/json', body: JSON.stringify(json) };
  }
  const body = messages
    ? ANTHROPIC_EVENTS.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
    : `${OPENAI_CHUNKS.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
  return { contentType: 'text/event-stream', body };
}

function answer(req: IncomingMessage, res: ServerResponse): void {
  let raw = '';
  req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
  req.on('end', () => {
    recorded.push({ url: req.url ?? '', headers: req.headers });
    const stream = raw ? (JSON.parse(raw) as { stream?: boolean }).stream === true : false;
    const { contentType, body } = reply((req.url ?? '').split('?')[0] ?? '', stream);
    res.writeHead(200, { 'content-type': contentType }).end(body);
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
  for (const [name, value] of Object.entries(VENDOR_ENV)) vi.stubEnv(name, value);
  for (const name of ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'LLM_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function configFor(provider: string, baseUrl: string): AppConfig {
  return buildTestConfig({
    allowUnpricedModels: true,
    defaultProvider: provider,
    defaultModel: MODEL,
    baseUrls: { [provider]: baseUrl },
    credentials: { anthropicApiKey: VENDOR_KEYS.anthropic, openaiApiKey: VENDOR_KEYS.openai, customApiKey: CUSTOM_KEY },
  });
}

async function streamText(model: ReturnType<typeof createModel>): Promise<void> {
  for await (const event of model.stream([new Message({ role: 'user', content: [new TextBlock('ping')] })])) void event;
}

const router = (): LlmRouter => new LlmRouter(undefined, undefined, undefined, { allowUnpricedModels: true, retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });

/** Every header value of every recorded request, lowercased names first, to look for vendor values in. */
const sentValues = (): string[] => recorded.flatMap(({ headers }) =>
  Object.entries(headers).flatMap(([name, value]) => [name, ...(Array.isArray(value) ? value : [value ?? ''])]));

describe('an agent model on a custom endpoint, with every vendor setting in the environment', () => {
  it.each([
    ['an Anthropic-style endpoint', '/anthropic', '/anthropic/v1/messages'],
    ['an OpenAI-compatible endpoint', '/proxy', '/proxy/v1/chat/completions'],
    ['an Azure OpenAI deployment', '/openai/deployments/d1', '/openai/deployments/d1/chat/completions'],
  ])('sends %s only the custom key, and no vendor header, account or key', async (_name, base, path) => {
    await streamText(createModel(configFor('custom', `${origin}${base}`)));

    expect(recorded.map(({ url }) => url)).toEqual([path]);
    const sent = sentValues();
    expect(sent.some((value) => value.includes(CUSTOM_KEY))).toBe(true);
    for (const vendor of VENDOR_VALUES) expect(sent.filter((value) => value.includes(vendor))).toEqual([]);
    for (const header of ['anthropic-beta', 'x-ant-account', 'x-openai-account', 'openai-organization', 'openai-project']) {
      expect(recorded[0]?.headers[header]).toBeUndefined();
    }
  });

  it('still names the Messages protocol version on an Anthropic-style endpoint', async () => {
    await streamText(createModel(configFor('custom', `${origin}/anthropic`)));

    expect(recorded[0]?.headers['anthropic-version']).toEqual(expect.any(String));
    expect(recorded[0]?.headers['x-api-key']).toBe(CUSTOM_KEY);
  });

  it.each(['/anthropic', '/proxy', '/openai/deployments/d1'])('sends the router\'s custom calls on %s none of them either', async (base) => {
    await router().complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'custom', baseUrl: `${origin}${base}`, apiKey: CUSTOM_KEY });

    expect(recorded).toHaveLength(1);
    for (const vendor of VENDOR_VALUES) expect(sentValues().filter((value) => value.includes(vendor))).toEqual([]);
  });
});

describe('an agent model on its vendor\'s own endpoint', () => {
  it('sends the Anthropic provider the ANTHROPIC_CUSTOM_HEADERS headers, which are its own', async () => {
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'anthropic-beta: env-beta-2026\nX-Ant-Account: ant-account-env');

    await streamText(createModel(configFor('anthropic', `${origin}/an`)));

    expect(recorded[0]?.headers).toMatchObject({ 'anthropic-beta': 'env-beta-2026', 'x-ant-account': 'ant-account-env', authorization: `Bearer ${VENDOR_KEYS.anthropic}` });
  });

  it('sends the OpenAI provider its organization, project and OPENAI_CUSTOM_HEADERS, which are its own, with its API key', async () => {
    vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-OpenAI-Account: oa-account-env');

    await streamText(createModel(configFor('openai', `${origin}/oa`)));

    expect(recorded[0]?.headers).toMatchObject({
      authorization: `Bearer ${VENDOR_KEYS.openai}`,
      'openai-organization': 'org-env',
      'openai-project': 'proj-env',
      'x-openai-account': 'oa-account-env',
    });
  });
});

describe('the Anthropic provider on Claude in Azure AI Foundry', () => {
  /** URLs the fetch spy answered for Azure hosts. */
  const intercepted: string[] = [];

  beforeEach(() => {
    intercepted.length = 0;
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.hostname.endsWith('.azure.com')) return realFetch(input, init);
      intercepted.push(url.href);
      const stream = typeof init?.body === 'string' && (JSON.parse(init.body) as { stream?: boolean }).stream === true;
      const { contentType, body } = reply(url.pathname, stream);
      return new Response(body, { status: 200, headers: { 'content-type': contentType } });
    });
  });

  const FOUNDRY = 'https://contoso.services.ai.azure.com';

  it.each([
    ['its resource path', `${FOUNDRY}/anthropic`, `${FOUNDRY}/anthropic/v1/messages`],
    ['its resource path with a slash', `${FOUNDRY}/anthropic/`, `${FOUNDRY}/anthropic/v1/messages`],
    ['its versioned API root', `${FOUNDRY}/anthropic/v1`, `${FOUNDRY}/anthropic/v1/messages`],
    ['its versioned API root with a slash', `${FOUNDRY}/anthropic/v1/`, `${FOUNDRY}/anthropic/v1/messages`],
    ['its versioned API root with a query', `${FOUNDRY}/anthropic/v1?api-version=2025-05-01`, `${FOUNDRY}/anthropic/v1/messages?api-version=2025-05-01`],
  ])('calls one /v1/messages on %s, on the agent path, the router and its probe alike', async (_name, base, expected) => {
    for (const provider of ['anthropic', 'custom'] as const) {
      await streamText(createModel(configFor(provider, base)));
      await router().complete({ prompt: 'ping', model: MODEL, temperature: 0, provider, baseUrl: base, apiKey: 'k' });
      await router().probe({ provider, model: MODEL, baseUrl: base, apiKey: 'k' });
    }

    expect(intercepted).toEqual(Array.from({ length: 6 }, () => expected));
  });
});

describe('a router call that names its own base URL with no key of its own', () => {
  it.each(['anthropic', 'openai', 'custom'] as const)('is refused on %s with why: a caller base URL needs a caller key', async (provider) => {
    const call = router().complete({ prompt: 'ping', model: MODEL, temperature: 0, provider, baseUrl: `${origin}/caller` });

    await expect(call).rejects.toMatchObject({ kind: 'configuration', message: expect.stringMatching(/caller-supplied baseUrl needs a caller-supplied apiKey/) });
    expect(recorded).toEqual([]);
  });

  it('is refused on the stream path too', async () => {
    const chunks = router().stream({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'anthropic', baseUrl: `${origin}/caller` });

    await expect((async () => { for await (const chunk of chunks) void chunk; })()).rejects.toMatchObject({ kind: 'configuration', message: expect.stringMatching(/caller-supplied baseUrl/) });
    expect(recorded).toEqual([]);
  });
});
