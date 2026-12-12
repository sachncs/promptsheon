import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { LlmRouter } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { CLAUDE_MODEL_ID } from './helpers/claude.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

/*
 * The SDK's framework integrations are tested against gateway responses kept
 * in packages/sdk/test/fixtures/gateway/. This suite proves each fixture is
 * what this server's /v1/chat/completions actually answers, with Claude
 * replayed from its recorded exchanges, so the SDK tests cannot drift from
 * the route. Identifiers, timestamps and latency vary per call and are
 * normalised on both sides.
 *
 * After an intended change to the route's output, rewrite the fixtures with
 * `PROMPTSHEON_WRITE_SDK_FIXTURES=1 pnpm --filter @promptsheon/server exec vitest run test/sdk-gateway-fixtures.test.ts`
 * and review the diff.
 */

const SDK_FIXTURES = fileURLToPath(new URL('../../sdk/test/fixtures/gateway/', import.meta.url));
const WRITE_ENV = 'PROMPTSHEON_WRITE_SDK_FIXTURES';
const READY = { model: CLAUDE_MODEL_ID, max_tokens: 1024, messages: [{ role: 'user', content: 'Reply with the single word: ready' }] };

/** Replaces the per-call fields of a gateway response with fixed values. */
function normalise(body: string): string {
  return body
    .replace(/"id":"chatcmpl-[0-9a-f-]+"/g, '"id":"chatcmpl-recorded"')
    .replace(/"created":\d+/g, '"created":1765497600')
    .replace(/"latency_ms":\d+/g, '"latency_ms":0');
}

function matchesFixture(name: string, body: string): void {
  const path = `${SDK_FIXTURES}${name}`;
  if (process.env[WRITE_ENV] === '1') {
    mkdirSync(SDK_FIXTURES, { recursive: true });
    writeFileSync(path, normalise(body));
  }
  expect(existsSync(path), `${path} is missing; write it with ${WRITE_ENV}=1`).toBe(true);
  expect(normalise(body)).toBe(readFileSync(path, 'utf8'));
}

/** The route over the production gateway and router, Claude replayed. */
function claudeApp(
  router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = new LlmRouter({ anthropicApiKey: 'replayed' }),
  perInvocationUsd = 1,
) {
  const db = buildTestDb();
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
  registerOpenAiGatewayRoutes(app, {
    gateway: new Gateway({
      cache: new ResponseCache(),
      fallback: new FallbackChain([{ provider: 'anthropic', model: CLAUDE_MODEL_ID }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router,
      spend: new SpendGate({ perInvocationUsd, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) }),
    }),
    defaultProvider: () => 'anthropic',
  });
  const close = async (): Promise<void> => { await app.close(); db.close(); };
  return { app, close };
}

describe('SDK gateway fixtures match the live route', () => {
  it('chat-completion.json: a buffered completion', async () => {
    const server = claudeApp();
    const response = await server.app.inject({ method: 'POST', url: '/v1/chat/completions', payload: READY });
    expect(response.statusCode).toBe(200);
    matchesFixture('chat-completion.json', response.body);
    await server.close();
  });

  it('chat-completion-stream.sse: a streamed completion with usage', async () => {
    const server = claudeApp();
    const response = await server.app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...READY, stream: true, stream_options: { include_usage: true } } });
    expect(response.statusCode).toBe(200);
    matchesFixture('chat-completion-stream.sse', response.body);
    await server.close();
  });

  it('error-cost-cap.json: a refusal by the cost caps', async () => {
    // A per-call cap below the call's worst-case cost: the real spend gate refuses it before Claude is asked.
    const server = claudeApp(undefined, 0.000_001);
    const response = await server.app.inject({ method: 'POST', url: '/v1/chat/completions', payload: READY });
    expect(response.statusCode).toBe(402);
    matchesFixture('error-cost-cap.json', response.body);
    await server.close();
  });

  it('chat-completion-stream-error.sse: a stream that fails after its first chunk', async () => {
    const server = claudeApp({
      completeWithEstimateFlag: () => Promise.reject(new Error('unused')),
      stream: async function* () {
        yield { text: 'rea' };
        throw new ProviderError({ provider: 'anthropic', kind: 'overloaded', message: 'Overloaded', statusCode: 529 });
      },
    });
    const response = await server.app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...READY, stream: true } });
    expect(response.statusCode).toBe(200);
    matchesFixture('chat-completion-stream-error.sse', response.body);
    await server.close();
  });
});
