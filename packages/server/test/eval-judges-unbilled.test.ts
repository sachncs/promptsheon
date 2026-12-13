import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { EvaluatorRegistry } from '../src/agents/evaluation/registry.js';
import { LLMScorer } from '../src/agents/evaluation/scorers.js';
import { CostCapExceededError } from '../src/hardening/cost-caps.js';
import { buildTestConfig } from './helpers/config.js';

/**
 * The scorer and the evaluator registry call real provider models, which
 * cost money. Built without a model factory they are unbilled: every judge
 * call is refused by the spend gate before it leaves the process. A local fake
 * provider proves no request reaches it, whatever the configured provider.
 */

let server: Server;
let origin: string;
let requests = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"the fake provider must not be reached"}}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => { requests = 0; });

const configs: Array<[string, () => AppConfig]> = [
  ['anthropic', () => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5', baseUrls: { anthropic: origin }, credentials: { anthropicApiKey: 'fake' } })],
  ['openai', () => buildTestConfig({ defaultProvider: 'openai', defaultModel: 'gpt-4o-mini', baseUrls: { openai: `${origin}/v1` }, credentials: { openaiApiKey: 'fake' } })],
  ['custom', () => buildTestConfig({ defaultProvider: 'custom', defaultModel: 'claude-haiku-5-5', baseUrls: { custom: origin }, credentials: { customApiKey: 'fake' } })],
];
const input = { actual: 'Paris', expected: 'Paris', inputs: { question: 'Capital of France?' } };

describe.each(configs)('unbilled judges on the %s provider', (_provider, config) => {
  it('refuse the legacy scorer call before it reaches the provider', async () => {
    await expect(new LLMScorer(config()).score(input)).rejects.toMatchObject({ cause: expect.any(CostCapExceededError) });
    expect(requests).toBe(0);
  });

  it.each(['helpfulness', 'faithfulness', 'trajectory'])('refuse the registry\'s %s judge before it reaches the provider', async (name) => {
    await expect(new EvaluatorRegistry(config()).get(name).evaluate(input)).rejects.toMatchObject({ cause: expect.any(CostCapExceededError) });
    expect(requests).toBe(0);
  });
});
