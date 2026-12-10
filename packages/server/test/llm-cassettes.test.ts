import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CassetteMismatchError, cassetteFetch, loadCassette } from '../evals/cassette.js';
import type { LlmStreamChunk } from '../src/llm/completion-types.js';
import { LlmRouter, type LlmCompleteRequest } from '../src/llm/router.js';

// Recorded from the live API by `pnpm eval:cassettes`; the expectations below are what was recorded.
const CASSETTES = join(fileURLToPath(new URL('.', import.meta.url)), 'cassettes');

function replay(name: string): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(cassetteFetch(loadCassette(join(CASSETTES, `${name}.json`))));
}

const router = () => new LlmRouter(undefined, undefined, undefined, { retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });

const request = (prompt: string, maxTokens: number): LlmCompleteRequest => ({
  provider: 'anthropic',
  model: 'claude-haiku-5-5',
  prompt,
  temperature: 0,
  maxTokens,
  apiKey: 'replayed',
});

async function collect(source: AsyncIterable<LlmStreamChunk>): Promise<LlmStreamChunk[]> {
  const chunks: LlmStreamChunk[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('recorded Anthropic exchanges', () => {
  it('parses a real completion with its usage and stop reason', async () => {
    replay('anthropic-complete');
    const result = await router().complete(request('Reply with exactly the word: pong', 16));
    expect(result).toMatchObject({ content: 'pong', promptTokens: 20, completionTokens: 4, stopReason: 'end_turn', model: 'claude-haiku-5-5' });
    expect(result.costUsd).toBeGreaterThan(0);
  });

  it('reports a real truncated completion through its stop reason, with its billed usage', async () => {
    replay('anthropic-complete-truncated');
    const result = await router().complete(request('Count from 1 to 50, separated by spaces.', 5));
    expect(result).toMatchObject({ content: '1 2 3', promptTokens: 25, completionTokens: 5, stopReason: 'max_tokens' });
  });

  it('parses a real stream, including its ping events and padded frames', async () => {
    replay('anthropic-stream');
    const chunks = await collect(router().stream(request('Reply with exactly the words: ping pong', 16)));
    expect(chunks.map((chunk) => chunk.text).join('')).toBe('ping pong');
    expect(chunks.at(-1)).toMatchObject({ done: true, promptTokens: 22, completionTokens: 6, stopReason: 'end_turn' });
  });

  it('reports a real truncated stream through its stop reason', async () => {
    replay('anthropic-stream-truncated');
    const chunks = await collect(router().stream(request('Count from 1 to 50, separated by spaces.', 5)));
    expect(chunks.map((chunk) => chunk.text).join('')).toBe('1 2 3');
    expect(chunks.at(-1)).toMatchObject({ done: true, completionTokens: 5, stopReason: 'max_tokens' });
  });

  it('fails when the router sends a request the recording did not see', async () => {
    replay('anthropic-complete');
    const failure = await router().complete(request('Reply with exactly the word: pong', 32)).catch((error: unknown) => error);
    expect((failure as Error).cause).toBeInstanceOf(CassetteMismatchError);
  });
});
