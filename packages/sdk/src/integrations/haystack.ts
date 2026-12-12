/**
 * Haystack adapter for promptsheon.
 *
 * `PromptsheonGenerator` implements the structural subset of
 * Haystack's `OpenAIGenerator` interface so existing Haystack
 * pipelines can drop in promptsheon without code changes. Calls go
 * to the promptsheon OpenAI-compatible gateway.
 *
 * Usage:
 *   import { PromptsheonGenerator } from '@promptsheon/sdk/integrations/haystack';
 *   const generator = new PromptsheonGenerator({
 *     gatewayUrl: 'https://promptsheon.example.com',
 *     apiKey: process.env.PROMPTSHEON_API_KEY!,
 *     model: 'claude-haiku-5-5',
 *   });
 *   const result = await generator.run({ prompt: 'Hello' });
 */

import {
  createChatCompletion,
  streamChatCompletion,
  type GatewayChatMessage,
  type GatewayChatRequest,
  type GatewayConnection,
} from './internal/gateway-client.js';

export { PromptsheonGatewayError } from './internal/gateway-client.js';

export interface PromptsheonHaystackOptions {
  gatewayUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /** Optional system message prepended to every call. */
  systemPrompt?: string;
  headers?: Record<string, string>;
}

/** Prompt input of a Haystack generator call. */
export interface HaystackPrompt {
  prompt: string;
}

/** One streamed chunk in Haystack's shape. The last carries `finish_reason` and `usage` in `meta`. */
export interface HaystackStreamChunk {
  content: string;
  meta: Record<string, unknown>;
}

/** Replies and metadata in Haystack's generator shape. */
export interface HaystackAnswer {
  replies: Array<{ text: string; meta: Record<string, unknown> }>;
  meta: Record<string, unknown>;
}

/**
 * Structural subset of Haystack's `OpenAIGenerator`. We don't
 * import from `@haystack/core` so this package stays
 * framework-optional.
 */
export class PromptsheonGenerator {
  private readonly connection: GatewayConnection;

  constructor(private readonly opts: PromptsheonHaystackOptions) {
    this.connection = { gatewayUrl: opts.gatewayUrl, apiKey: opts.apiKey, headers: opts.headers };
  }

  /**
   * Run a single prompt through the promptsheon gateway and
   * return a Haystack-shaped reply.
   *
   * @throws PromptsheonGatewayError when the gateway refuses or fails the call.
   */
  async run(input: HaystackPrompt): Promise<HaystackAnswer> {
    const completion = await createChatCompletion(this.connection, this.requestOf(input));
    return {
      replies: [{ text: completion.text, meta: { model: completion.model, finish_reason: completion.finishReason } }],
      meta: {
        model: completion.model,
        usage: completion.usage,
      },
    };
  }

  /**
   * Streams the answer as the gateway produces it: one chunk per delta,
   * then a final empty chunk whose `meta` carries the finish reason and
   * usage.
   *
   * @throws PromptsheonGatewayError when the gateway refuses the call or the stream fails.
   */
  async *stream(input: HaystackPrompt): AsyncIterableIterator<HaystackStreamChunk> {
    const meta: Record<string, unknown> = { model: this.opts.model };
    for await (const event of streamChatCompletion(this.connection, this.requestOf(input))) {
      if (event.type === 'text') yield { content: event.text, meta: { model: this.opts.model } };
      else if (event.type === 'finish') meta['finish_reason'] = event.finishReason;
      else meta['usage'] = event.usage;
    }
    yield { content: '', meta };
  }

  private requestOf(input: HaystackPrompt): GatewayChatRequest {
    const messages: GatewayChatMessage[] = [];
    if (this.opts.systemPrompt) messages.push({ role: 'system', content: this.opts.systemPrompt });
    messages.push({ role: 'user', content: input.prompt });
    return {
      model: this.opts.model,
      messages,
      temperature: this.opts.temperature,
      max_tokens: this.opts.maxTokens,
    };
  }
}
