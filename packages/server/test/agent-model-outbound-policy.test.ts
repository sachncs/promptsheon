import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Message, TextBlock } from '@strands-agents/sdk';
import type { AppConfig } from '@promptsheon/shared';
import { createModel } from '../src/agents/model.js';
import { buildTestConfig } from './helpers/config.js';

/*
 * Agent models call a configured endpoint the way the router does: a redirect
 * is never followed (so the key and the prompt are never replayed to the
 * host it names), and an endpoint other than a vendor's own API is held to
 * the server's outbound policy. Both hosts below are local fakes; no real
 * provider is reached.
 */

const CUSTOM_KEY = 'sk-custom-agent-key';

interface FakeHost {
  url: string;
  requests: IncomingHttpHeaders[];
  server: Server;
}

async function startHost(handle: (respond: (status: number, headers: Record<string, string>) => void) => void): Promise<FakeHost> {
  const requests: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push(req.headers);
      handle((status, headers) => res.writeHead(status, headers).end());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, server };
}

/** Receives whatever a redirect sends on, standing for a metadata service or another origin. */
let sink: FakeHost;
/** The configured endpoint, which answers every call with a 307 to {@link sink}. */
let redirector: FakeHost;

beforeAll(async () => {
  sink = await startHost((respond) => respond(500, {}));
  redirector = await startHost((respond) => respond(307, { location: `${sink.url}/latest/meta-data` }));
});
afterAll(async () => {
  await Promise.all([sink, redirector].map((host) => new Promise<void>((resolve) => host.server.close(() => resolve()))));
});
beforeEach(() => {
  sink.requests.length = 0;
  redirector.requests.length = 0;
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function configFor(provider: 'anthropic' | 'openai' | 'custom', baseUrl: string, server: Partial<AppConfig['server']> = {}): AppConfig {
  const config = buildTestConfig({
    defaultProvider: provider,
    defaultModel: 'test-model',
    baseUrls: { [provider]: baseUrl },
    credentials: { anthropicApiKey: CUSTOM_KEY, openaiApiKey: CUSTOM_KEY, customApiKey: CUSTOM_KEY },
  });
  return { ...config, server: { ...config.server, ...server } };
}

async function streamText(model: ReturnType<typeof createModel>): Promise<void> {
  for await (const event of model.stream([new Message({ role: 'user', content: [new TextBlock('ping')] })])) void event;
}

describe('agent models never follow a redirect', () => {
  it.each([
    ['a custom Anthropic-style endpoint', 'custom', '/anthropic'],
    ['a custom OpenAI-compatible endpoint', 'custom', '/v1'],
    ['a custom Azure OpenAI deployment', 'custom', '/openai/deployments/gpt?api-version=2024-10-21'],
    ['a configured Anthropic endpoint', 'anthropic', ''],
    ['a configured OpenAI endpoint', 'openai', '/v1'],
  ] as const)('fails the call instead of replaying it from %s', async (_name, provider, path) => {
    const model = createModel(configFor(provider, `${redirector.url}${path}`));

    await expect(streamText(model)).rejects.toThrow();

    expect(redirector.requests.length).toBeGreaterThan(0);
    expect(sink.requests).toEqual([]);
  });
});

describe('agent models hold a configured endpoint to the outbound policy', () => {
  const PRODUCTION = { nodeEnv: 'production', allowPrivateNetworks: false } as const;

  it('refuses a configured endpoint at a private address in production', () => {
    expect(() => createModel(configFor('custom', 'http://169.254.169.254/v1', PRODUCTION))).toThrow(/baseUrl refused/);
    expect(() => createModel(configFor('custom', `${redirector.url}/anthropic`, PRODUCTION))).toThrow(/baseUrl refused/);
  });

  it('connects to a configured endpoint through the pinned dispatcher, so DNS rebinding cannot reach a private address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 400 }));
    const model = createModel(configFor('custom', 'https://gateway.example.com/v1', PRODUCTION));

    await expect(streamText(model)).rejects.toThrow();

    const init: unknown = fetchSpy.mock.calls[0]?.[1];
    expect(init).toMatchObject({ redirect: 'error', dispatcher: expect.anything() });
  });

  it('keeps calling a private endpoint where the policy allows private networks (development)', async () => {
    const model = createModel(configFor('custom', `${redirector.url}/v1`, { nodeEnv: 'development' }));

    await expect(streamText(model)).rejects.toThrow();

    expect(redirector.requests.length).toBeGreaterThan(0);
  });
});
