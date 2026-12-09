import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmRouter, type LlmCompleteRequest, type LlmStreamChunk } from '../src/llm/router.js';

const request = (overrides: Partial<LlmCompleteRequest> = {}): LlmCompleteRequest => ({
  prompt: 'hello',
  model: 'claude-haiku-5-5',
  temperature: 0,
  provider: 'anthropic',
  apiKey: 'test-key',
  baseUrl: 'https://anthropic.example',
  ...overrides,
});

const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const sse = (...frames: string[]): Response =>
  new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

// These tests exercise wire parsing with placeholder models; pricing is covered in llm-router-pricing.
const router = (): LlmRouter => new LlmRouter(undefined, undefined, undefined, {
  allowUnpricedModels: true,
  retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
});

async function collect(source: AsyncIterable<LlmStreamChunk>): Promise<LlmStreamChunk[]> {
  const chunks: LlmStreamChunk[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
}

const start = (usage: Record<string, number>) => frame('message_start', { type: 'message_start', message: { usage } });
const delta = (text: string) => frame('content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text } });
const finish = (stopReason: string, outputTokens: number) =>
  frame('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: outputTokens } });
const stop = frame('message_stop', { type: 'message_stop' });

afterEach(() => { vi.restoreAllMocks(); });

describe('Anthropic stream', () => {
  it('finishes on message_stop with provider usage, cache tokens and stop reason', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(
      start({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 90, cache_creation_input_tokens: 5 }),
      frame('ping', { type: 'ping' }),
      delta('hel'),
      delta('lo'),
      finish('end_turn', 7),
      stop,
    ));
    const chunks = await collect(router().stream(request()));
    expect(chunks.map((chunk) => chunk.text).join('')).toBe('hello');
    expect(chunks.at(-1)).toEqual({
      text: '', done: true, stopReason: 'end_turn',
      promptTokens: 105, completionTokens: 7, cacheReadTokens: 90, cacheWriteTokens: 5,
    });
  });

  it('keeps the max_tokens stop reason so callers can see the truncation', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(start({ input_tokens: 1 }), delta('cut'), finish('max_tokens', 3), stop));
    const chunks = await collect(router().stream(request()));
    expect(chunks.at(-1)?.stopReason).toBe('max_tokens');
  });

  it('raises a typed retryable error for a mid-stream overloaded_error frame', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(
      start({ input_tokens: 1 }),
      delta('partial'),
      frame('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    ));
    const error = await collect(router().stream(request())).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'overloaded', statusCode: 529, retryable: true });
  });

  it('reports a stream that ends before message_stop as truncated', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(start({ input_tokens: 1 }), delta('partial')));
    const error = await collect(router().stream(request())).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind: 'truncated', retryable: false });
  });

  it('rejects malformed JSON and schema-invalid frames with a typed protocol error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sse('data: {not json\n\n'));
    await expect(collect(router().stream(request()))).rejects.toMatchObject({ name: 'ProviderError', kind: 'protocol' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sse(frame('message_delta', { type: 'message_delta' })));
    await expect(collect(router().stream(request()))).rejects.toMatchObject({ name: 'ProviderError', kind: 'protocol' });
  });

  it('handles CRLF line endings and frames split across chunks', async () => {
    const text = [start({ input_tokens: 2 }), delta('hi'), finish('end_turn', 1), stop].join('').replace(/\n/g, '\r\n');
    const encoder = new TextEncoder();
    const bytes = encoder.encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
        controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    const chunks = await collect(router().stream(request()));
    expect(chunks.map((chunk) => chunk.text).join('')).toBe('hi');
    expect(chunks.at(-1)).toMatchObject({ done: true, promptTokens: 2, completionTokens: 1 });
  });

  it('retries an overloaded response before any output is produced', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 529 }))
      .mockResolvedValueOnce(sse(start({ input_tokens: 1 }), delta('ok'), finish('end_turn', 1), stop));
    const retrying = new LlmRouter(undefined, undefined, undefined, {
      retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => undefined },
    });
    const chunks = await collect(retrying.stream(request()));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(chunks.map((chunk) => chunk.text).join('')).toBe('ok');
  });
});

describe('OpenAI stream', () => {
  const openAi = (overrides: Partial<LlmCompleteRequest> = {}) =>
    request({ provider: 'openai', model: 'gpt-test', baseUrl: 'https://openai.example', ...overrides });
  const data = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

  it('asks for usage and reports finish_reason and provider usage', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(
      data({ choices: [{ delta: { content: 'hi' } }] }),
      data({ choices: [{ delta: {}, finish_reason: 'length' }] }),
      data({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } }),
      'data: [DONE]\n\n',
    ));
    const chunks = await collect(router().stream(openAi()));
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body['stream_options']).toEqual({ include_usage: true });
    expect(chunks.at(-1)).toEqual({ text: '', done: true, stopReason: 'max_tokens', promptTokens: 12, completionTokens: 4 });
  });

  it('reports cached prompt tokens from the usage chunk', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(
      data({ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] }),
      data({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 8 } } }),
      'data: [DONE]\n\n',
    ));
    const chunks = await collect(router().stream(openAi()));
    expect(chunks.at(-1)).toMatchObject({ done: true, promptTokens: 12, cacheReadTokens: 8 });
  });

  it('reports a body that ends without [DONE] or finish_reason as truncated', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(data({ choices: [{ delta: { content: 'hi' } }] })));
    await expect(collect(router().stream(openAi()))).rejects.toMatchObject({ kind: 'truncated' });
  });
});

describe('stream transport failures', () => {
  const failingBody = (error: Error): Response => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(delta('par'))); },
      pull() { throw error; },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  it.each([
    ['TimeoutError', 'timeout', true],
    ['AbortError', 'aborted', false],
    ['Error', 'network', true],
  ] as const)('types a %s raised while reading the body as %s', async (name, kind, retryable) => {
    const cause = Object.assign(new Error('socket'), { name });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(failingBody(cause));
    const error = await collect(router().stream(request())).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProviderError', kind, retryable });
  });
});
