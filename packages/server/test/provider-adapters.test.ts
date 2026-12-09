import { describe, expect, it } from 'vitest';
import { RouterModelAdapter } from '../src/application/provider-adapters.js';

const request = (signal: AbortSignal) => ({ provider: 'openai', model: 'gpt-test', systemPrompt: 'system', input: 'input', maxOutputTokens: 100, temperature: 0, signal });

describe('RouterModelAdapter', () => {
  it('normalizes a valid provider response', async () => {
    const adapter = new RouterModelAdapter({ complete: async (input) => ({ content: `${input.provider}:ok`, promptTokens: 2, completionTokens: 3, costUsd: 0.01, model: input.model, stopReason: 'end_turn' as const }) });
    await expect(adapter.invoke(request(new AbortController().signal))).resolves.toMatchObject({ text: 'openai:ok', promptTokens: 2, completionTokens: 3, costUsd: 0.01 });
  });

  it('rejects malformed provider responses', async () => {
    const adapter = new RouterModelAdapter({ complete: async () => ({ content: 42 } as never) });
    await expect(adapter.invoke(request(new AbortController().signal))).rejects.toThrow();
  });

  it('does not call a provider after cancellation', async () => {
    let calls = 0;
    const adapter = new RouterModelAdapter({ complete: async () => { calls++; throw new Error('should not call'); } });
    const controller = new AbortController();
    controller.abort();
    await expect(adapter.invoke(request(controller.signal))).rejects.toThrow('cancelled');
    expect(calls).toBe(0);
  });

  it('preserves provider rate-limit classification', async () => {
    const error = Object.assign(new Error('too many requests'), { statusCode: 429 });
    const adapter = new RouterModelAdapter({ complete: async () => { throw error; } });
    await expect(adapter.invoke(request(new AbortController().signal))).rejects.toMatchObject({ statusCode: 429 });
  });

  it('forwards provider timeout failures without converting them into success', async () => {
    const adapter = new RouterModelAdapter({ complete: async (input) => {
      expect(input.signal?.aborted).toBe(false);
      throw Object.assign(new Error('provider timeout'), { name: 'TimeoutError' });
    } });
    await expect(adapter.invoke(request(new AbortController().signal))).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('forwards the output token budget to the router', async () => {
    let seen: number | undefined;
    const adapter = new RouterModelAdapter({ complete: async (input) => {
      seen = input.maxTokens;
      return { content: 'ok', promptTokens: 1, completionTokens: 1, costUsd: 0, model: input.model, stopReason: 'end_turn' };
    } });
    await adapter.invoke(request(new AbortController().signal));
    expect(seen).toBe(100);
  });

  it.each(['max_tokens', 'pause_turn'] as const)('fails a response that stopped on %s instead of returning partial text', async (stopReason) => {
    const adapter = new RouterModelAdapter({ complete: async (input) => (
      { content: 'cut off', promptTokens: 1, completionTokens: 1, costUsd: 0, model: input.model, stopReason }
    ) });
    await expect(adapter.invoke(request(new AbortController().signal))).rejects.toMatchObject({ name: 'ProviderError', kind: 'truncated', retryable: false });
  });

  it('carries the billed cost of a truncated answer, and of one cancelled after it arrived', async () => {
    const truncated = new RouterModelAdapter({ complete: async (input) => (
      { content: 'cut off', promptTokens: 40, completionTokens: 100, costUsd: 0.25, model: input.model, stopReason: 'max_tokens' as const }
    ) });
    await expect(truncated.invoke(request(new AbortController().signal)))
      .rejects.toMatchObject({ kind: 'truncated', billed: { costUsd: 0.25, promptTokens: 40, completionTokens: 100 } });

    const controller = new AbortController();
    const cancelled = new RouterModelAdapter({ complete: async (input) => {
      controller.abort();
      return { content: 'ok', promptTokens: 4, completionTokens: 5, costUsd: 0.5, model: input.model, stopReason: 'end_turn' as const };
    } });
    await expect(cancelled.invoke(request(controller.signal)))
      .rejects.toMatchObject({ kind: 'aborted', message: 'model invocation cancelled', billed: { costUsd: 0.5 } });
  });
});
