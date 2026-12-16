import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmRouter, type LlmCompleteRequest } from '../src/llm/router.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { computeCostUsd } from '../src/llm/pricing.js';

const anthropicRequest = (overrides: Partial<LlmCompleteRequest> = {}): LlmCompleteRequest => ({
  prompt: 'hello',
  model: 'claude-haiku-5-5',
  temperature: 0.2,
  provider: 'anthropic',
  apiKey: 'test-key',
  baseUrl: 'https://anthropic.example',
  ...overrides,
});

const anthropicBody = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5 },
  ...overrides,
});

const json = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });

function routerWith(sleeps: number[], overrides: { maxAttempts?: number; random?: () => number; timeoutMs?: number } = {}): LlmRouter {
  return new LlmRouter(undefined, undefined, undefined, {
    timeoutMs: overrides.timeoutMs ?? 60_000,
    allowUnpricedModels: true,
    retry: {
      maxAttempts: overrides.maxAttempts ?? 3,
      baseDelayMs: 100,
      maxDelayMs: 5_000,
      random: overrides.random ?? (() => 1),
      sleep: async (ms) => { sleeps.push(ms); },
    },
  });
}

afterEach(() => { vi.restoreAllMocks(); });

describe('provider retry policy', () => {
  it('refuses to follow a redirect from a provider endpoint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(anthropicBody()));
    await routerWith([]).complete(anthropicRequest());
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it('retries a 429 and honours retry-after', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json('{}', 429, { 'retry-after': '2' }))
      .mockResolvedValueOnce(json(anthropicBody()));
    const sleeps: number[] = [];
    const result = await routerWith(sleeps).complete(anthropicRequest());
    expect(result.content).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
  });

  it.each([529, 500, 502, 503, 504])('retries a %i response', async (status) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json('{}', status))
      .mockResolvedValueOnce(json(anthropicBody()));
    await routerWith([]).complete(anthropicRequest());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a network failure', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json(anthropicBody()));
    await routerWith([]).complete(anthropicRequest());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 404, 422])('never retries a %i response', async (status) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json('{"error":"bad"}', status));
    const error = await routerWith([]).complete(anthropicRequest()).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ statusCode: status, retryable: false, provider: 'anthropic' });
  });

  it.each([501, 505, 511])('never retries a %i response: the server cannot serve this request, however often it is sent', async (status) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json('{"error":"no recorded exchange"}', status));
    const error = await routerWith([], { maxAttempts: 6 }).complete(anthropicRequest()).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ name: 'ProviderError', statusCode: status, retryable: false, kind: 'unsupported' });
  });

  it('gives up after the attempt budget and surfaces a typed retryable error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json('{}', 529));
    const error = await routerWith([]).complete(anthropicRequest()).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toMatchObject({ name: 'ProviderError', statusCode: 529, retryable: true, kind: 'overloaded' });
  });

  it('applies full jitter to the exponential backoff', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json('{}', 500));
    const sleeps: number[] = [];
    await routerWith(sleeps, { random: () => 0.5 }).complete(anthropicRequest()).catch(() => undefined);
    expect(sleeps).toEqual([50, 100]);
  });

  it('does not wait for a retry-after beyond the maximum delay', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json('{}', 429, { 'retry-after': '3600' }));
    const sleeps: number[] = [];
    const error = await routerWith(sleeps).complete(anthropicRequest()).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(error).toMatchObject({ statusCode: 429, retryAfterMs: 3_600_000 });
  });
});

describe('provider cancellation', () => {
  it('combines the caller signal with the request timeout', async () => {
    let seen: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      seen = init?.signal ?? undefined;
      return json(anthropicBody());
    });
    const controller = new AbortController();
    await routerWith([]).complete(anthropicRequest({ signal: controller.signal }));
    expect(seen).toBeDefined();
    expect(seen).not.toBe(controller.signal);
    expect(seen?.aborted).toBe(false);
    controller.abort();
    expect(seen?.aborted).toBe(true);
  });

  it('times out a hung upstream even when the caller supplies a signal', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }));
    const error = await routerWith([], { maxAttempts: 1, timeoutMs: 20 })
      .complete(anthropicRequest({ signal: new AbortController().signal })).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'timeout', retryable: true });
  });

  it('does not retry once the caller has aborted', async () => {
    const controller = new AbortController();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    const error = await routerWith([]).complete(anthropicRequest({ signal: controller.signal })).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'aborted', retryable: false });
  });
});

describe('request shaping', () => {
  const bodyOf = (fetchMock: ReturnType<typeof vi.spyOn>): Record<string, unknown> =>
    JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as Record<string, unknown>;

  it('defaults max_tokens high enough for adaptive thinking and accepts an override', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(anthropicBody()));
    await routerWith([]).complete(anthropicRequest());
    expect(bodyOf(fetchMock)['max_tokens']).toBe(8192);
    fetchMock.mockClear();
    await routerWith([]).complete(anthropicRequest({ maxTokens: 300 }));
    expect(bodyOf(fetchMock)['max_tokens']).toBe(300);
  });

  it('omits temperature for the Claude 5 family and keeps it for older models', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(anthropicBody()));
    await routerWith([]).complete(anthropicRequest());
    expect(bodyOf(fetchMock)).not.toHaveProperty('temperature');
    fetchMock.mockClear();
    await routerWith([]).complete(anthropicRequest({ model: 'claude-3-5-haiku-20241022' }));
    expect(bodyOf(fetchMock)['temperature']).toBe(0.2);
  });
});

describe('completion outcome', () => {
  it('reports max_tokens truncation through stopReason', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(anthropicBody({ stop_reason: 'max_tokens' })));
    const result = await routerWith([]).complete(anthropicRequest());
    expect(result.stopReason).toBe('max_tokens');
  });

  it('ignores thinking blocks and joins text blocks', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(anthropicBody({
      content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
    })));
    const result = await routerWith([]).complete(anthropicRequest());
    expect(result).toMatchObject({ content: 'ab', stopReason: 'end_turn' });
  });

  it.each([
    ['refusal', 'refusal'],
    ['tool_use', 'unexpected_output'],
  ])('fails typed on stop_reason %s instead of returning an empty success', async (stopReason, kind) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(anthropicBody({
      content: [{ type: stopReason === 'tool_use' ? 'tool_use' : 'text', id: 't', name: 'n', input: {}, text: '' }],
      stop_reason: stopReason,
    })));
    const error = await routerWith([]).complete(anthropicRequest()).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind, retryable: false });
  });

  it('reports what a refused answer was billed, so spend accounting can book it', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(anthropicBody({ stop_reason: 'refusal', usage: { input_tokens: 1000, output_tokens: 200 } })));
    const error = await routerWith([]).complete(anthropicRequest()).catch((e: unknown) => e);
    const costUsd = computeCostUsd('claude-haiku-5-5', { inputTokens: 1000, outputTokens: 200 });
    expect(costUsd).toBeGreaterThan(0);
    expect(error).toMatchObject({ kind: 'refusal', billed: { costUsd, promptTokens: 1000, completionTokens: 200 } });
  });

  it('prices cache reads and writes through the shared price table', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(anthropicBody({
      usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 1000, cache_read_input_tokens: 4000 },
    })));
    const result = await routerWith([]).complete(anthropicRequest());
    expect(result).toMatchObject({ promptTokens: 5100, completionTokens: 50, cacheReadTokens: 4000, cacheWriteTokens: 1000 });
    expect(result.costUsd).toBeCloseTo(computeCostUsd('claude-haiku-5-5', {
      inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 4000, cacheWriteInputTokens: 1000,
    }) ?? Number.NaN, 12);
  });
});

describe('Bedrock outcome', () => {
  it('classifies an SDK throttle as a typed retryable error and keeps its status', async () => {
    const send = vi.fn().mockRejectedValue(Object.assign(new Error('Too many requests'), { $metadata: { httpStatusCode: 429 } }));
    const error = await new LlmRouter(undefined, undefined, { send }, { allowUnpricedModels: true })
      .complete({ prompt: 'p', model: 'm', temperature: 0, provider: 'bedrock' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'rate_limited', statusCode: 429, retryable: true });
  });

  it('reports stop reason and cache usage, and omits temperature for Claude 5 models', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: 'cut' }] } },
      stopReason: 'max_tokens',
      usage: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 100, cacheWriteInputTokens: 0 },
    });
    const result = await new LlmRouter(undefined, undefined, { send }, { allowUnpricedModels: true })
      .complete({ prompt: 'p', model: 'global.anthropic.claude-haiku-5-5', temperature: 0.5, provider: 'bedrock' });
    expect(result).toMatchObject({ stopReason: 'max_tokens', promptTokens: 110, cacheReadTokens: 100 });
    const input = (send.mock.calls[0]?.[0] as { input: { inferenceConfig: Record<string, unknown> } }).input;
    expect(input.inferenceConfig).not.toHaveProperty('temperature');
    expect(result.costUsd).toBeGreaterThan(0);
  });
});

describe('Bedrock cancellation', () => {
  it('reports a caller abort as aborted, not as a network fault', async () => {
    const controller = new AbortController();
    const send = vi.fn().mockImplementation(() => {
      controller.abort();
      return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
    const error = await new LlmRouter(undefined, undefined, { send }, { allowUnpricedModels: true })
      .complete({ prompt: 'p', model: 'm', temperature: 0, provider: 'bedrock', signal: controller.signal })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'aborted', retryable: false });
  });
});
