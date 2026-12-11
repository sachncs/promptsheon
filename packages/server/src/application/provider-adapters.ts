import { z } from 'zod';
import { ProviderError } from '../llm/provider-error.js';
import type { LlmRouter } from '../llm/router.js';
import type { ModelAdapter, ModelRequest, ModelResponse } from './execution-ports.js';

const ProviderResponseSchema = z.strictObject({
  content: z.string(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().finite().nonnegative(),
  model: z.string().min(1),
  stopReason: z.enum(['end_turn', 'stop_sequence', 'max_tokens', 'tool_use', 'refusal', 'content_filter', 'pause_turn', 'other']),
});

/**
 * Adapts the existing LLM router to the provider-neutral execution port.
 *
 * The port carries only text, so an answer that stopped on `max_tokens` or
 * `pause_turn` is rejected here rather than passed on as if it were whole.
 */
export class RouterModelAdapter implements ModelAdapter {
  constructor(
    private readonly router: Pick<LlmRouter, 'complete'>,
    readonly provider = '*',
  ) {}

  async invoke(request: ModelRequest): Promise<ModelResponse> {
    if (request.signal.aborted) throw new Error('model invocation cancelled');
    const provider = this.provider === '*' ? request.provider ?? 'custom' : this.provider;
    const response = ProviderResponseSchema.parse(await this.router.complete({
      prompt: `${request.systemPrompt}\n\n${request.input}`,
      model: request.model,
      temperature: request.temperature,
      maxTokens: request.maxOutputTokens,
      provider,
      signal: request.signal,
    }));
    // From here on the response was billed, so a rejection must carry its cost.
    const billed = { costUsd: response.costUsd, promptTokens: response.promptTokens, completionTokens: response.completionTokens };
    if (request.signal.aborted) {
      throw new ProviderError({ provider, kind: 'aborted', message: 'model invocation cancelled', billed });
    }
    if (response.stopReason === 'max_tokens' || response.stopReason === 'pause_turn') {
      throw new ProviderError({
        provider,
        kind: 'truncated',
        message: `${request.model} stopped before finishing (${response.stopReason}); raise the output token limit`,
        billed,
      });
    }
    return {
      text: response.content,
      promptTokens: response.promptTokens,
      completionTokens: response.completionTokens,
      ...(response.cacheReadTokens === undefined ? {} : { cacheReadTokens: response.cacheReadTokens }),
      ...(response.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: response.cacheWriteTokens }),
      costUsd: response.costUsd,
    };
  }
}
