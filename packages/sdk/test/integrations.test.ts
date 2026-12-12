import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withPromptsheon, type VercelLanguageModel, type VercelStreamPart } from '../src/integrations/vercel-ai-sdk.js';
import { PromptsheonLLM } from '../src/integrations/llamaindex.js';
import { PromptsheonGenerator } from '../src/integrations/haystack.js';
import { PromptsheonGatewayError, createChatCompletion, streamChatCompletion } from '../src/integrations/internal/gateway-client.js';

/**
 * Gateway responses recorded from the server's real /v1/chat/completions
 * route (Claude replayed); packages/server/test/sdk-gateway-fixtures.test.ts
 * proves they still match what the route answers.
 */
const FIXTURES = new URL('./fixtures/gateway/', import.meta.url);

function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

/** How the local gateway answers the next request. */
interface Answer {
  fixture: string;
  status?: number;
  /** Send only the first `bytes` of the fixture, as a connection cut short would. */
  bytes?: number;
}

interface RecordedRequest {
  path: string;
  body: Record<string, unknown>;
  auth: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * A local HTTP endpoint that records every request the adapters send and
 * answers with a recorded gateway response, so the adapters' wire format and
 * parsing are tested without the Fastify stack or any model.
 */
async function startGateway(): Promise<{ url: string; requests: RecordedRequest[]; answer: (answer: Answer) => void; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const answers: Answer[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (piece: Buffer) => { raw += piece.toString('utf8'); });
    req.on('end', () => {
      requests.push({ path: req.url ?? '', body: raw ? JSON.parse(raw) as Record<string, unknown> : {}, auth: req.headers['authorization'], headers: req.headers });
      const answer = answers.shift() ?? { fixture: 'chat-completion.json' };
      const body = fixture(answer.fixture);
      res.writeHead(answer.status ?? 200, { 'content-type': answer.fixture.endsWith('.sse') ? 'text/event-stream' : 'application/json' });
      res.end(answer.bytes === undefined ? body : body.slice(0, answer.bytes));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    answer: (answer) => { answers.push(answer); },
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

let gw: Awaited<ReturnType<typeof startGateway>>;

beforeEach(async () => { gw = await startGateway(); });
afterEach(async () => { await gw.close(); });

const MODEL = 'claude-haiku-5-5';

function innerModel(provider = 'anthropic.messages', modelId = MODEL): VercelLanguageModel {
  return {
    specificationVersion: 'v1',
    provider,
    modelId,
    async doGenerate() { throw new Error('the inner model must not be called'); },
    async doStream() { throw new Error('the inner model must not be called'); },
  };
}

async function readParts(stream: ReadableStream<VercelStreamPart>): Promise<VercelStreamPart[]> {
  const parts: VercelStreamPart[] = [];
  const reader = stream.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
  return parts;
}

async function drain<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

describe('Vercel AI SDK adapter', () => {
  it('sends doGenerate to the gateway and reads the recorded completion', async () => {
    const wrapped = withPromptsheon(innerModel(), { gatewayUrl: `${gw.url}/`, apiKey: 'tk', headers: { 'x-trace-id': 't-1' } });

    const result = await wrapped.doGenerate({ inputFormat: 'prompt', prompt: 'hi', maxTokens: 1024 });

    expect(result).toMatchObject({
      text: 'ready',
      finishReason: 'stop',
      usage: { promptTokens: 18, completionTokens: 4, totalTokens: 22 },
      response: { id: 'chatcmpl-recorded', modelId: MODEL, timestamp: new Date(1765497600 * 1000) },
    });
    expect(gw.requests[0]).toMatchObject({ path: '/v1/chat/completions', auth: 'Bearer tk' });
    expect(gw.requests[0]?.headers['x-trace-id']).toBe('t-1');
    expect(gw.requests[0]?.body).toEqual({ model: MODEL, provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1024, stream: false });
  });

  it('streams the recorded completion as text deltas and one finish part with usage', async () => {
    gw.answer({ fixture: 'chat-completion-stream.sse' });
    const wrapped = withPromptsheon(innerModel(), { gatewayUrl: gw.url, apiKey: 'tk' });

    const result = await wrapped.doStream({ inputFormat: 'prompt', prompt: 'ping' });
    const parts = await readParts(result.stream);

    expect(parts).toEqual([
      { type: 'text-delta', textDelta: 'ready' },
      { type: 'finish', finishReason: 'stop', usage: { promptTokens: 18, completionTokens: 4, totalTokens: 22 } },
    ]);
    expect(gw.requests[0]?.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('turns a stream that fails after it started into an error part', async () => {
    gw.answer({ fixture: 'chat-completion-stream-error.sse' });
    const wrapped = withPromptsheon(innerModel(), { gatewayUrl: gw.url, apiKey: 'tk' });

    const parts = await readParts((await wrapped.doStream({ inputFormat: 'prompt', prompt: 'ping' })).stream);

    expect(parts[0]).toEqual({ type: 'text-delta', textDelta: 'rea' });
    expect(parts[1]?.type).toBe('error');
    expect(parts[1]?.error).toMatchObject({ name: 'PromptsheonGatewayError', status: 200, code: 'PROVIDER_ERROR', type: 'api_error' });
    expect(parts).toHaveLength(2);
  });

  it('reports a stream cut off before [DONE] as an error, not a finish', async () => {
    const recorded = fixture('chat-completion-stream.sse');
    gw.answer({ fixture: 'chat-completion-stream.sse', bytes: recorded.indexOf('data: [DONE]') });
    const wrapped = withPromptsheon(innerModel(), { gatewayUrl: gw.url, apiKey: 'tk' });

    const parts = await readParts((await wrapped.doStream({ inputFormat: 'prompt', prompt: 'ping' })).stream);

    expect(parts.at(-1)).toMatchObject({ type: 'error', error: { code: 'STREAM_TRUNCATED' } });
    expect(parts.some((part) => part.type === 'finish')).toBe(false);
  });

  it('rejects doGenerate with the gateway error when the gateway refuses the call', async () => {
    gw.answer({ fixture: 'error-cost-cap.json', status: 402 });
    const wrapped = withPromptsheon(innerModel(), { gatewayUrl: gw.url, apiKey: 'tk' });

    const error = await wrapped.doGenerate({ inputFormat: 'prompt', prompt: 'hi' }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PromptsheonGatewayError);
    expect(error).toMatchObject({ status: 402, code: 'COST_CAP_EXCEEDED', type: 'insufficient_quota' });
  });

  it('passes through provider + modelId overrides', () => {
    const wrapped = withPromptsheon(innerModel('openai', 'gpt-4'), { gatewayUrl: gw.url, apiKey: 'tk', provider: 'promptsheon', modelId: MODEL });
    expect(wrapped.provider).toBe('promptsheon');
    expect(wrapped.modelId).toBe(MODEL);
  });

  it.each([
    ['openai.chat', 'openai'],
    ['anthropic.messages', 'anthropic'],
    ['promptsheon', undefined],
    ['simulated', undefined],
  ])('sends framework provider %s to the gateway as %s', async (provider, expected) => {
    const wrapped = withPromptsheon(innerModel(provider), { gatewayUrl: gw.url, apiKey: 'tk' });
    await wrapped.doGenerate({ inputFormat: 'prompt', prompt: 'hello' });
    expect(gw.requests[0]?.body['provider']).toBe(expected);
  });

  it('maps messages to the OpenAI shape and refuses tool messages', async () => {
    const wrapped = withPromptsheon(innerModel(), { gatewayUrl: gw.url, apiKey: 'tk' });
    await wrapped.doGenerate({
      inputFormat: 'messages',
      messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: [{ type: 'text', text: 'go' }] }],
    });
    expect(gw.requests[0]?.body['messages']).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
    ]);

    await expect(wrapped.doGenerate({ inputFormat: 'messages', messages: [{ role: 'tool', content: 'x' }] })).rejects.toThrow('no tools');
    expect(gw.requests).toHaveLength(1);
  });
});

describe('LlamaIndex adapter', () => {
  it('complete() sends the prompt and reads the recorded completion', async () => {
    const llm = new PromptsheonLLM({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });

    const response = await llm.complete({ prompt: 'summarize this' });

    expect(response.text).toBe('ready');
    expect(response.message).toEqual({ role: 'assistant', content: 'ready' });
    expect(gw.requests[0]).toMatchObject({ auth: 'Bearer k' });
    expect(gw.requests[0]?.body).toMatchObject({ model: MODEL, messages: [{ role: 'user', content: 'summarize this' }], stream: false });
  });

  it('chat() forwards the message list and threads temperature + maxTokens', async () => {
    const llm = new PromptsheonLLM({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL, temperature: 0.3, maxTokens: 256 });

    await llm.chat({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'usr' }] });

    expect(gw.requests[0]?.body).toMatchObject({
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'usr' }],
      temperature: 0.3,
      max_tokens: 256,
    });
  });

  it('complete({ stream: true }) yields the recorded deltas', async () => {
    gw.answer({ fixture: 'chat-completion-stream.sse' });
    const llm = new PromptsheonLLM({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });

    const parts = await drain(await llm.complete({ prompt: 'x', stream: true }));

    expect(parts.map((part) => part.text)).toEqual(['ready']);
    expect(gw.requests[0]?.body).toMatchObject({ stream: true });
  });

  it('chat({ stream: true }) yields deltas and raises a mid-stream failure', async () => {
    gw.answer({ fixture: 'chat-completion-stream-error.sse' });
    const llm = new PromptsheonLLM({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });
    const deltas: string[] = [];

    const error = await (async () => {
      for await (const chunk of await llm.chat({ messages: [{ role: 'user', content: 'x' }], stream: true })) deltas.push(chunk.delta);
    })().catch((caught: unknown) => caught);

    expect(deltas).toEqual(['rea']);
    expect(error).toMatchObject({ name: 'PromptsheonGatewayError', code: 'PROVIDER_ERROR' });
  });

  it('raises the gateway error when the gateway refuses the call', async () => {
    gw.answer({ fixture: 'error-cost-cap.json', status: 402 });
    const llm = new PromptsheonLLM({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });
    await expect(llm.complete({ prompt: 'x' })).rejects.toMatchObject({ status: 402, code: 'COST_CAP_EXCEEDED' });
  });

  it('refuses tool messages instead of dropping them', async () => {
    const llm = new PromptsheonLLM({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });
    await expect(llm.chat({ messages: [{ role: 'tool', content: 'x' }] })).rejects.toThrow('no tools');
    expect(gw.requests).toHaveLength(0);
  });
});

describe('Haystack adapter', () => {
  it('run() returns a Haystack-shaped answer from the recorded completion', async () => {
    const generator = new PromptsheonGenerator({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL, systemPrompt: 'be brief', maxTokens: 1024 });

    const result = await generator.run({ prompt: 'hi' });

    expect(result.replies).toEqual([{ text: 'ready', meta: { model: MODEL, finish_reason: 'stop' } }]);
    expect(result.meta).toEqual({ model: MODEL, usage: { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 } });
    expect(gw.requests[0]?.body).toMatchObject({
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
      max_tokens: 1024,
    });
  });

  it('stream() yields the gateway deltas, then the finish reason and usage', async () => {
    gw.answer({ fixture: 'chat-completion-stream.sse' });
    const generator = new PromptsheonGenerator({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });

    const chunks = await drain(generator.stream({ prompt: 'x' }));

    expect(chunks).toEqual([
      { content: 'ready', meta: { model: MODEL } },
      { content: '', meta: { model: MODEL, finish_reason: 'stop', usage: { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 } } },
    ]);
    expect(gw.requests[0]?.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('stream() raises a refusal before any chunk', async () => {
    gw.answer({ fixture: 'error-cost-cap.json', status: 402 });
    const generator = new PromptsheonGenerator({ gatewayUrl: gw.url, apiKey: 'k', model: MODEL });
    await expect(drain(generator.stream({ prompt: 'x' }))).rejects.toMatchObject({ code: 'COST_CAP_EXCEEDED' });
  });
});

describe('gateway URL', () => {
  it.each([
    ['a bare origin', '', '/v1/chat/completions'],
    ['a trailing slash', '/', '/v1/chat/completions'],
    ['a path prefix with trailing slashes', '/promptsheon//', '/promptsheon/v1/chat/completions'],
    ['a query, which is kept after the path', '/promptsheon?team=a&tier=b', '/promptsheon/v1/chat/completions?team=a&tier=b'],
    ['a query on a bare origin', '?team=a', '/v1/chat/completions?team=a'],
    ['a fragment, which is never sent', '/p?team=a#key=secret', '/p/v1/chat/completions?team=a'],
  ])('reaches the chat completions route under %s', async (_name, suffix, expected) => {
    // fetch drops a fragment before the gateway could see it, so the URL handed to fetch is checked too.
    const fetched = vi.spyOn(globalThis, 'fetch');
    try {
      await createChatCompletion({ gatewayUrl: `${gw.url}${suffix}`, apiKey: 'k' }, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] });

      expect(fetched.mock.calls.map(([input]) => String(input))).toEqual([`${gw.url}${expected}`]);
    } finally {
      fetched.mockRestore();
    }
    expect(gw.requests.map((request) => request.path)).toEqual([expected]);
  });

  it('streams to the same URL, query kept', async () => {
    gw.answer({ fixture: 'chat-completion-stream.sse' });

    await drain(streamChatCompletion({ gatewayUrl: `${gw.url}/p?team=a`, apiKey: 'k' }, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }));

    expect(gw.requests.map((request) => request.path)).toEqual(['/p/v1/chat/completions?team=a']);
  });

  it('refuses a gateway URL that is not a URL without quoting it or sending anything', async () => {
    const call = createChatCompletion({ gatewayUrl: 'not a url?key=secret', apiKey: 'k' }, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] });

    await expect(call).rejects.toThrow(TypeError);
    await expect(call).rejects.not.toThrow(/secret/);
    expect(gw.requests).toEqual([]);
  });
});
