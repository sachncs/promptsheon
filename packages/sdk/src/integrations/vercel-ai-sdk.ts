/**
 * Vercel AI SDK adapter for promptsheon.
 *
 * `withPromptsheon(model, options)` wraps any model that implements
 * Vercel AI's `LanguageModelV1` shape so the call flows through the
 * promptsheon gateway (which is OpenAI-compatible). The wrapper
 * delegates `provider`, `modelId`, and `specificationVersion` to
 * the inner model and intercepts `doGenerate` / `doStream` to
 * rewrite the request to the gateway URL.
 *
 * Streams end with one `finish` part carrying the finish reason and
 * usage the gateway reported; a failure becomes an `error` part.
 *
 * The Vercel AI SDK types are declared structurally here rather
 * than imported from `ai` so the SDK package stays
 * framework-optional. Consumers install `@ai-sdk/provider` as
 * a peer dep when they wire this adapter up; their model object
 * must satisfy the structural shape below.
 *
 * Usage:
 *   import { anthropic } from '@ai-sdk/anthropic';
 *   import { withPromptsheon } from '@promptsheon/sdk/integrations/vercel-ai-sdk';
 *
 *   const base = anthropic('claude-haiku-5-5');
 *   const model = withPromptsheon(base, {
 *     gatewayUrl: 'https://promptsheon.example.com',
 *     apiKey: process.env.PROMPTSHEON_API_KEY!,
 *   });
 *   const { text } = await generateText({ model, prompt: 'Hello' });
 */

import type { LlmProvider } from '@promptsheon/shared';
import {
  createChatCompletion,
  streamChatCompletion,
  type GatewayChatMessage,
  type GatewayChatRequest,
  type GatewayConnection,
  type GatewayStreamEvent,
  type GatewayUsage,
} from './internal/gateway-client.js';

export { PromptsheonGatewayError } from './internal/gateway-client.js';

export interface PromptsheonVercelOptions {
  /** Base URL of the promptsheon server (e.g. https://promptsheon.example.com). */
  gatewayUrl: string;
  /** Org-scoped bearer token. */
  apiKey: string;
  /** Optional override for the model id sent to the gateway. */
  modelId?: string;
  /** Optional override for the provider name sent to the gateway. */
  provider?: string;
  /** Extra headers to attach (e.g. trace id). */
  headers?: Record<string, string>;
}

function normalizeGatewayProvider(provider: string | undefined): LlmProvider | undefined {
  if (!provider) return undefined;
  const value = provider.toLowerCase();
  if (value.includes('anthropic')) return 'anthropic';
  if (value.includes('bedrock')) return 'bedrock';
  if (value.includes('custom')) return 'custom';
  if (value === 'openai' || value.startsWith('openai.')) return 'openai';
  return undefined;
}

/** A chat message in the Vercel AI SDK's shape. */
export interface VercelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: string; text?: string }>;
}

/** Generation options in the Vercel AI SDK's language-model shape. */
export interface VercelGenerateOptions {
  inputFormat: 'messages' | 'prompt';
  mode?: 'regular' | 'tool-choice';
  prompt?: string;
  messages?: VercelMessage[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  stopSequences?: string[];
  tools?: unknown;
  toolChoice?: unknown;
  /** Cancels the gateway call. */
  abortSignal?: AbortSignal | undefined;
}

/** Generation result in the Vercel AI SDK's shape. */
export interface VercelGenerateResult {
  text: string;
  finishReason: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  rawCall: { rawPrompt: unknown; rawSettings: Record<string, unknown> };
  warnings?: unknown[];
  providerMetadata?: Record<string, unknown>;
  response?: { id?: string; modelId?: string; timestamp?: Date };
}

/** One part of a Vercel AI SDK stream: text delta, finish or error. */
export interface VercelStreamPart {
  type: 'text-delta' | 'finish' | 'error' | 'tool-call' | 'tool-result' | 'source' | 'reasoning' | 'finish-step';
  textDelta?: string;
  finishReason?: string;
  usage?: VercelGenerateResult['usage'];
  error?: unknown;
}

/** A Vercel AI SDK stream with its raw call details. */
export interface VercelStreamResult {
  stream: ReadableStream<VercelStreamPart>;
  rawCall: { rawPrompt: unknown; rawSettings: Record<string, unknown> };
}

/** Structural subset of Vercel AI SDK's LanguageModelV1 we wrap. */
export interface VercelLanguageModel {
  specificationVersion: 'v1';
  provider: string;
  modelId: string;
  defaultObjectGenerationMode?: 'json' | 'tool' | undefined;
  doGenerate(options: VercelGenerateOptions): Promise<VercelGenerateResult>;
  doStream(options: VercelGenerateOptions): Promise<VercelStreamResult>;
}

/** Vercel AI SDK v1 finish reasons. */
type VercelFinishReason = 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other' | 'unknown';

/** Maps an OpenAI `finish_reason` onto the Vercel AI SDK vocabulary. */
function vercelFinishReason(finishReason: string | undefined): VercelFinishReason {
  switch (finishReason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content-filter';
    case 'tool_calls':
      return 'tool-calls';
    case undefined:
      return 'unknown';
    default:
      return 'other';
  }
}

function vercelUsage(usage: GatewayUsage | undefined): VercelGenerateResult['usage'] {
  return {
    promptTokens: usage?.prompt_tokens ?? 0,
    completionTokens: usage?.completion_tokens ?? 0,
    totalTokens: usage?.total_tokens ?? 0,
  };
}

/**
 * Wrap a Vercel AI SDK model so its calls flow through promptsheon's
 * OpenAI-compatible gateway. The wrapper preserves the inner
 * model's metadata (provider, modelId) so downstream code that
 * introspects the model still works. Gateway failures reject
 * `doGenerate`; in `doStream` they arrive as an `error` part.
 */
export function withPromptsheon(
  inner: VercelLanguageModel,
  opts: PromptsheonVercelOptions,
): VercelLanguageModel {
  const connection: GatewayConnection = { gatewayUrl: opts.gatewayUrl, apiKey: opts.apiKey, headers: opts.headers };
  return {
    specificationVersion: 'v1',
    provider: opts.provider ?? inner.provider,
    modelId: opts.modelId ?? inner.modelId,
    defaultObjectGenerationMode: inner.defaultObjectGenerationMode,
    async doGenerate(options): Promise<VercelGenerateResult> {
      const body = toGatewayRequest(inner, opts, options);
      const completion = await createChatCompletion(connection, body, options.abortSignal);
      return {
        text: completion.text,
        finishReason: vercelFinishReason(completion.finishReason),
        usage: vercelUsage(completion.usage),
        rawCall: { rawPrompt: body, rawSettings: {} },
        response: {
          id: completion.id,
          modelId: completion.model,
          timestamp: new Date(completion.created * 1000),
        },
      };
    },
    async doStream(options): Promise<VercelStreamResult> {
      const body = toGatewayRequest(inner, opts, options);
      const events = streamChatCompletion(connection, body, options.abortSignal);
      return {
        stream: streamParts(events),
        rawCall: { rawPrompt: { ...body, stream: true }, rawSettings: {} },
      };
    },
  };
}

function toGatewayRequest(
  inner: VercelLanguageModel,
  opts: PromptsheonVercelOptions,
  options: VercelGenerateOptions,
): GatewayChatRequest {
  const messages: GatewayChatMessage[] = options.messages
    ? options.messages.map(toGatewayMessage)
    : options.prompt !== undefined
      ? [{ role: 'user', content: options.prompt }]
      : [];
  const provider = normalizeGatewayProvider(opts.provider) ?? normalizeGatewayProvider(inner.provider);
  return {
    model: opts.modelId ?? inner.modelId,
    ...(provider ? { provider } : {}),
    messages,
    max_tokens: options.maxTokens,
    temperature: options.temperature,
    top_p: options.topP,
    frequency_penalty: options.frequencyPenalty,
    presence_penalty: options.presencePenalty,
    stop: options.stopSequences,
  };
}

/**
 * The gateway message for a Vercel message. Tool messages are refused rather
 * than dropped: the gateway offers no tools, so the conversation could not be
 * sent as written.
 */
function toGatewayMessage(message: VercelMessage): GatewayChatMessage {
  if (message.role === 'tool') throw new Error('the promptsheon gateway offers no tools, so tool messages cannot be sent');
  return {
    role: message.role,
    content: typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => ({ type: 'text' as const, text: part.text ?? '' })),
  };
}

/** Adapts gateway stream events to Vercel stream parts: text deltas, one finish part with usage, or an error part. */
function streamParts(events: AsyncGenerator<GatewayStreamEvent>): ReadableStream<VercelStreamPart> {
  let finishReason: string | undefined;
  let usage: GatewayUsage | undefined;
  return new ReadableStream<VercelStreamPart>({
    // Reads events until one becomes a part: a pull that enqueues nothing is not called again.
    async pull(controller) {
      try {
        while (true) {
          const next = await events.next();
          if (next.done) {
            controller.enqueue({ type: 'finish', finishReason: vercelFinishReason(finishReason), usage: vercelUsage(usage) });
            controller.close();
            return;
          }
          const event = next.value;
          if (event.type === 'text') {
            controller.enqueue({ type: 'text-delta', textDelta: event.text });
            return;
          }
          if (event.type === 'finish') finishReason = event.finishReason;
          else usage = event.usage;
        }
      } catch (error) {
        controller.enqueue({ type: 'error', error });
        controller.close();
      }
    },
    async cancel() {
      await events.return(undefined);
    },
  });
}
