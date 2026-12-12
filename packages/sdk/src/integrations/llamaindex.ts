/**
 * LlamaIndex adapter for promptsheon.
 *
 * `PromptsheonLLM` implements LlamaIndex's `BaseLLM` structural
 * shape (defined below) so it slots into `Settings.llm` or any
 * `ServiceContext.llm` slot. Calls go to the promptsheon
 * OpenAI-compatible gateway, which bills them to the caller's
 * organization under its cost caps.
 *
 * `complete` and `chat` answer buffered by default; with
 * `stream: true` they resolve to an async iterable of deltas, as
 * LlamaIndex's own LLMs do.
 *
 * Usage:
 *   import { PromptsheonLLM } from '@promptsheon/sdk/integrations/llamaindex';
 *   const llm = new PromptsheonLLM({ gatewayUrl, apiKey, model: 'claude-haiku-5-5' });
 *   const response = await llm.complete({ prompt: 'Hello' });
 *   for await (const part of await llm.complete({ prompt: 'Hello', stream: true })) process.stdout.write(part.text);
 */

import {
  createChatCompletion,
  streamChatCompletion,
  type GatewayChatMessage,
  type GatewayChatRequest,
  type GatewayConnection,
} from './internal/gateway-client.js';

export { PromptsheonGatewayError } from './internal/gateway-client.js';

export interface PromptsheonLlamaindexOptions {
  /** Base URL of the promptsheon server. */
  gatewayUrl: string;
  /** Org-scoped bearer token. */
  apiKey: string;
  /** Model id passed to the gateway (e.g. 'claude-haiku-5-5'). */
  model: string;
  /** Default temperature forwarded on every request. */
  temperature?: number;
  /** Default max tokens. */
  maxTokens?: number;
  /** Extra request headers. */
  headers?: Record<string, string>;
}

/** Structural subset of LlamaIndex's MessageLike. */
export interface LlamaindexMessageLike {
  role: 'system' | 'user' | 'assistant' | 'function' | 'tool';
  content: string;
}

/** Completion request in LlamaIndex's shape. */
export interface LlamaindexCompletionRequest {
  prompt?: string | undefined;
  messages?: LlamaindexMessageLike[] | undefined;
  stream?: boolean | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  topP?: number | undefined;
  stop?: string[] | undefined;
}

/** A chat message in LlamaIndex's shape. */
export interface LlamaindexChatMessage {
  role: string;
  content: string;
}

/** Completion response in LlamaIndex's shape. In a stream, `text` is the delta. */
export interface LlamaindexCompletionResponse {
  text: string;
  message: LlamaindexChatMessage;
  raw: unknown;
}

/** Chat request in LlamaIndex's shape. */
export interface LlamaindexChatRequest {
  messages: LlamaindexMessageLike[];
  stream?: boolean | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
}

/** One streamed chat delta in LlamaIndex's shape. */
export interface LlamaindexChatResponseChunk {
  delta: string;
  raw: unknown;
}

/**
 * The gateway message for a LlamaIndex one. Function and tool messages are
 * refused rather than dropped: the gateway offers no tools.
 */
function toGatewayMessage(message: LlamaindexMessageLike): GatewayChatMessage {
  if (message.role === 'function' || message.role === 'tool') {
    throw new Error('the promptsheon gateway offers no tools, so function and tool messages cannot be sent');
  }
  return { role: message.role, content: message.content };
}

/** LlamaIndex-compatible LLM that sends completions through the Promptsheon gateway. */
export class PromptsheonLLM {
  readonly metadata: {
    model: string;
    temperature: number;
    maxTokens: number | undefined;
  };

  private readonly connection: GatewayConnection;

  constructor(private readonly opts: PromptsheonLlamaindexOptions) {
    this.metadata = {
      model: this.opts.model,
      temperature: this.opts.temperature ?? 0.7,
      maxTokens: this.opts.maxTokens,
    };
    this.connection = { gatewayUrl: opts.gatewayUrl, apiKey: opts.apiKey, headers: opts.headers };
  }

  /**
   * Text-completion entry point, matching LlamaIndex's `BaseLLM.complete`:
   * one response, or with `stream: true` an iterable of deltas.
   *
   * @throws PromptsheonGatewayError when the gateway refuses or fails the call.
   */
  complete(request: LlamaindexCompletionRequest & { stream: true }): Promise<AsyncIterable<LlamaindexCompletionResponse>>;
  complete(request: LlamaindexCompletionRequest & { stream?: false | undefined }): Promise<LlamaindexCompletionResponse>;
  async complete(request: LlamaindexCompletionRequest): Promise<LlamaindexCompletionResponse | AsyncIterable<LlamaindexCompletionResponse>> {
    const body = this.requestOf(request);
    if (request.stream) return this.streamCompletion(body);
    const completion = await createChatCompletion(this.connection, body);
    return { text: completion.text, message: { role: 'assistant', content: completion.text }, raw: completion };
  }

  /**
   * Chat entry point, matching LlamaIndex's `BaseLLM.chat`: one response, or
   * with `stream: true` an iterable of deltas.
   *
   * @throws PromptsheonGatewayError when the gateway refuses or fails the call.
   */
  chat(request: LlamaindexChatRequest & { stream: true }): Promise<AsyncIterable<LlamaindexChatResponseChunk>>;
  chat(request: LlamaindexChatRequest & { stream?: false | undefined }): Promise<LlamaindexCompletionResponse>;
  async chat(request: LlamaindexChatRequest): Promise<LlamaindexCompletionResponse | AsyncIterable<LlamaindexChatResponseChunk>> {
    const input = { messages: request.messages, temperature: request.temperature, maxTokens: request.maxTokens };
    if (request.stream) return this.streamChat(this.requestOf(input));
    return this.complete(input);
  }

  private requestOf(request: LlamaindexCompletionRequest): GatewayChatRequest {
    const messages: GatewayChatMessage[] = request.messages
      ? request.messages.map(toGatewayMessage)
      : request.prompt !== undefined
        ? [{ role: 'user', content: request.prompt }]
        : [];
    return {
      model: this.opts.model,
      messages,
      temperature: request.temperature ?? this.opts.temperature,
      max_tokens: request.maxTokens ?? this.opts.maxTokens,
      top_p: request.topP,
      stop: request.stop,
    };
  }

  private async *streamCompletion(body: GatewayChatRequest): AsyncGenerator<LlamaindexCompletionResponse> {
    for await (const event of streamChatCompletion(this.connection, body)) {
      if (event.type === 'text') yield { text: event.text, message: { role: 'assistant', content: event.text }, raw: event };
    }
  }

  private async *streamChat(body: GatewayChatRequest): AsyncGenerator<LlamaindexChatResponseChunk> {
    for await (const event of streamChatCompletion(this.connection, body)) {
      if (event.type === 'text') yield { delta: event.text, raw: event };
    }
  }
}
