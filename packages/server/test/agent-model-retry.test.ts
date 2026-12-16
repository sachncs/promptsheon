import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Message, TextBlock } from '@strands-agents/sdk';
import { createModel } from '../src/agents/model.js';
import { buildTestConfig } from './helpers/config.js';

/*
 * Agent models are Strands models over the vendors' SDKs, and those SDKs
 * resend any 5xx on their own. A status that says the server cannot serve the
 * request at all (501 Not Implemented, as the record/replay server answers an
 * unrecorded request) gets the same answer however often it is sent, so it
 * must be sent once; a transient 5xx is still retried. No provider is
 * reached: fetch is stubbed.
 */

const KEY = 'sk-test-agent-key';

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function modelFor(provider: 'anthropic' | 'openai') {
  return createModel(buildTestConfig({
    defaultProvider: provider,
    defaultModel: 'test-model',
    baseUrls: { [provider]: provider === 'openai' ? 'https://provider.example/v1' : 'https://provider.example' },
    credentials: { anthropicApiKey: KEY, openaiApiKey: KEY },
  }));
}

async function streamText(model: ReturnType<typeof createModel>): Promise<void> {
  for await (const event of model.stream([new Message({ role: 'user', content: [new TextBlock('ping')] })])) void event;
}

/** Answers every request with `status`; `retry-after-ms: 0` keeps an SDK retry from waiting. */
function answerEvery(status: number) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response('{"error":{"type":"api_error","message":"no recorded exchange"}}', { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '0' } }));
}

describe.each(['anthropic', 'openai'] as const)('a %s agent model', (provider) => {
  it.each([501, 505, 511])('sends a request the server answers %i only once', async (status) => {
    const fetchSpy = answerEvery(status);
    await expect(streamText(modelFor(provider))).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('still retries a 503', async () => {
    const fetchSpy = answerEvery(503);
    await expect(streamText(modelFor(provider))).rejects.toThrow();
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(1);
  });
});
