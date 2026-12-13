import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { LlmRouter, type LlmCompleteRequest, type LlmProbeRequest } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';

/**
 * Every provider URL the router composes is sent to a local fake provider
 * that records the path and query it was asked for; no real host is reached.
 * The URL handed to fetch is recorded too, since fetch itself would strip a
 * fragment before the fake provider could see it.
 */

const KEY = 'test-key';
const MODEL = 'test-model';
const AZURE_QUERY = 'api-version=2024-10-21';

let server: Server;
let origin: string;
const requested: string[] = [];
const fetched: string[] = [];

/** Answers in the wire format the path asks for, streaming when the body says so. */
function answer(req: IncomingMessage, res: ServerResponse): void {
  let raw = '';
  req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
  req.on('end', () => {
    requested.push(req.url ?? '');
    const path = (req.url ?? '').split('?')[0] ?? '';
    const body = raw ? JSON.parse(raw) as { stream?: boolean } : {};
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [] }));
    } else if (path.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 },
      }));
    } else if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'pong' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`);
      res.end('data: [DONE]\n\n');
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
  requested.length = 0;
  fetched.length = 0;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    fetched.push(String(input));
    return realFetch(input, init);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const router = (): LlmRouter => new LlmRouter(undefined, undefined, undefined, { allowUnpricedModels: true });
const request = (provider: string, baseUrl: string): LlmCompleteRequest => ({ prompt: 'ping', model: MODEL, temperature: 0, provider, baseUrl, apiKey: KEY });

describe('provider URLs built from a base URL', () => {
  it.each([
    ['an Azure deployment, with no /v1 and its api-version kept', 'custom', `/openai/deployments/d1?${AZURE_QUERY}`, `/openai/deployments/d1/chat/completions?${AZURE_QUERY}`],
    ['an Azure deployment with a trailing slash', 'custom', `/openai/deployments/d1/?${AZURE_QUERY}`, `/openai/deployments/d1/chat/completions?${AZURE_QUERY}`],
    ['a proxy path with a query', 'custom', '/proxy?team=a&tier=b', '/proxy/v1/chat/completions?team=a&tier=b'],
    ['an API root already ending in /v1, with a query', 'custom', '/gw/v1?team=a', '/gw/v1/chat/completions?team=a'],
    ['a fragment, which is dropped', 'custom', '/gw#key=secret', '/gw/v1/chat/completions'],
    ['an Anthropic-style custom endpoint with a query', 'custom', '/anthropic?team=a', '/anthropic/v1/messages?team=a'],
    ['an OpenAI base with a query', 'openai', '/oa?team=a', '/oa/v1/chat/completions?team=a'],
    ['an OpenAI base already ending in /v1', 'openai', '/v1', '/v1/chat/completions'],
    ['an Anthropic base with a query', 'anthropic', '/an?team=a', '/an/v1/messages?team=a'],
  ])('completes against %s', async (_name, provider, base, expected) => {
    await expect(router().complete(request(provider, `${origin}${base}`))).resolves.toMatchObject({ content: 'pong' });

    expect(requested).toEqual([expected]);
    expect(fetched).toEqual([`${origin}${expected}`]);
  });

  it('streams to the same URL as a completion', async () => {
    const chunks: string[] = [];
    for await (const chunk of router().stream(request('custom', `${origin}/openai/deployments/d1?${AZURE_QUERY}#frag`))) chunks.push(chunk.text);

    expect(chunks.join('')).toBe('pong');
    expect(requested).toEqual([`/openai/deployments/d1/chat/completions?${AZURE_QUERY}`]);
    expect(fetched).toEqual([`${origin}/openai/deployments/d1/chat/completions?${AZURE_QUERY}`]);
  });

  it('uses the configured custom base URL the same way', async () => {
    const configured = new LlmRouter({ customApiKey: KEY }, { custom: `${origin}/openai/deployments/d1?${AZURE_QUERY}` }, undefined, { allowUnpricedModels: true });

    await configured.complete({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'custom' });

    expect(requested).toEqual([`/openai/deployments/d1/chat/completions?${AZURE_QUERY}`]);
  });

  it('refuses a base URL that is not a URL as a configuration error', async () => {
    await expect(router().complete(request('custom', 'not a url'))).rejects.toMatchObject({ kind: 'configuration' });
    expect(requested).toEqual([]);
  });
});

const probes: Array<[string, LlmProbeRequest['provider'], string, string]> = [
  ['an Azure deployment, at the /openai model list', 'custom', `/openai/deployments/d1?${AZURE_QUERY}`, `/openai/models?${AZURE_QUERY}`],
  ['a custom proxy with a query', 'custom', '/proxy?team=a#frag', '/proxy/v1/models?team=a'],
  ['an Anthropic-style custom endpoint with a query', 'custom', '/anthropic?team=a', '/anthropic/v1/messages?team=a'],
  ['an OpenAI base with a query', 'openai', '/oa?team=a', '/oa/v1/models?team=a'],
  ['an Anthropic-compatible base with a query', 'anthropic', '/an?team=a', '/an/v1/messages?team=a'],
];

describe('connection tests built from a base URL', () => {
  it.each(probes)('probes %s', async (_name, provider, base, expected) => {
    await expect(router().probe({ provider, model: MODEL, apiKey: KEY, baseUrl: `${origin}${base}` })).resolves.toMatchObject({ model: MODEL });

    expect(requested).toEqual([expected]);
    expect(fetched).toEqual([`${origin}${expected}`]);
  });
});

describe('the gateway on a caller-supplied endpoint', () => {
  const gateway = (db: ReturnType<typeof buildTestDb>): Gateway => new Gateway({
    cache: new ResponseCache(),
    fallback: new FallbackChain([{ provider: 'custom', model: MODEL }]),
    rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
    router: router(),
    spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) }, { allowUnpricedModels: true }),
  });
  const billed = { actorId: 'u1', organizationId: 'org-1', capabilityId: 'playground' };
  const azure = (): { prompt: string; model: string; temperature: number; provider: string; baseUrl: string; apiKey: string } =>
    ({ prompt: 'ping', model: MODEL, temperature: 0, provider: 'custom', baseUrl: `${origin}/openai/deployments/d1?${AZURE_QUERY}`, apiKey: KEY });

  it('sends buffered and streamed calls to the Azure deployment', async () => {
    const db = buildTestDb();
    try {
      await expect(gateway(db).complete(azure(), billed)).resolves.toMatchObject({ content: 'pong' });
      for await (const chunk of gateway(db).stream(azure(), billed)) void chunk;
    } finally {
      db.close();
    }

    expect(requested).toEqual([`/openai/deployments/d1/chat/completions?${AZURE_QUERY}`, `/openai/deployments/d1/chat/completions?${AZURE_QUERY}`]);
  });
});
