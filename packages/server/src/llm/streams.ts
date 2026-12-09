import { z } from 'zod';
import {
  mapAnthropicStopReason,
  mapOpenAiFinishReason,
  type LlmStopReason,
  type LlmStreamChunk,
} from './completion-types.js';
import { ProviderError } from './provider-error.js';

/** One server-sent event: the optional `event:` name and the joined `data:` payload. */
interface SseFrame {
  event: string | undefined;
  data: string;
}

/** Types a failure while the body is being read (the request timeout also covers the body). */
function bodyReadError(cause: unknown, provider: string): ProviderError {
  if (cause instanceof ProviderError) return cause;
  const name = cause instanceof Error ? cause.name : '';
  const kind = name === 'TimeoutError' ? 'timeout' : name === 'AbortError' ? 'aborted' : 'network';
  return new ProviderError({ provider, kind, message: `stream ended abnormally while reading the response (${kind})`, cause });
}

/**
 * Splits a response body into SSE frames. Handles CRLF, multi-chunk lines,
 * comment/keep-alive lines and a final frame with no trailing blank line.
 */
async function* sseFrames(response: Response, provider: string): AsyncIterable<SseFrame> {
  if (!response.body) {
    throw new ProviderError({ provider, kind: 'protocol', message: 'streaming provider returned an empty body' });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event: string | undefined;
  let data: string[] = [];
  const flush = (): SseFrame | undefined => {
    const frame = data.length > 0 ? { event, data: data.join('\n') } : undefined;
    event = undefined;
    data = [];
    return frame;
  };
  const consume = (line: string): SseFrame | undefined => {
    if (line === '') return flush();
    if (line.startsWith(':')) return undefined;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    return undefined;
  };
  try {
    while (true) {
      const part = await reader.read().catch((cause: unknown) => { throw bodyReadError(cause, provider); });
      buffer += decoder.decode(part.value, { stream: !part.done });
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const frame = consume(line);
        if (frame) yield frame;
      }
      if (part.done) break;
    }
    if (buffer !== '') {
      const frame = consume(buffer);
      if (frame) yield frame;
    }
    const last = flush();
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

function parseFrame<T>(frame: SseFrame, schema: z.ZodType<T>, provider: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(frame.data);
  } catch (cause) {
    throw new ProviderError({ provider, kind: 'protocol', message: 'provider sent a stream frame that is not valid JSON', cause });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ProviderError({ provider, kind: 'protocol', message: 'provider sent a malformed stream frame' });
  }
  return parsed.data;
}

const count = z.number().nonnegative();

const AnthropicUsageSchema = z.object({
  input_tokens: count.optional(),
  output_tokens: count.optional(),
  cache_creation_input_tokens: count.nullish(),
  cache_read_input_tokens: count.nullish(),
});

const AnthropicFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message_start'), message: z.object({ usage: AnthropicUsageSchema.optional() }) }),
  z.object({
    type: z.literal('content_block_delta'),
    delta: z.object({ type: z.string(), text: z.string().optional() }),
  }),
  z.object({
    type: z.literal('message_delta'),
    delta: z.object({ stop_reason: z.string().nullish() }),
    usage: AnthropicUsageSchema.optional(),
  }),
  z.object({ type: z.literal('message_stop') }),
  z.object({ type: z.literal('error'), error: z.object({ type: z.string(), message: z.string().optional() }) }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('content_block_start') }),
  z.object({ type: z.literal('content_block_stop') }),
]);

const ANTHROPIC_ERROR_STATUS: Readonly<Record<string, number>> = {
  overloaded_error: 529,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
};

function anthropicStreamError(error: { type: string; message?: string | undefined }, provider: string): ProviderError {
  const statusCode = ANTHROPIC_ERROR_STATUS[error.type];
  const kind = statusCode === 529 ? 'overloaded' : statusCode === 429 ? 'rate_limited' : statusCode !== undefined ? 'server_error' : 'client_error';
  return new ProviderError({
    provider,
    kind,
    message: `Anthropic stream failed with ${error.type}: ${error.message ?? 'no detail'}`,
    ...(statusCode === undefined ? {} : { statusCode }),
  });
}

/**
 * Streams an Anthropic Messages response. Ends on `message_stop` with the
 * provider's own usage and stop reason. An `error` frame, malformed frame or
 * a body that ends before `message_stop` raises a typed {@link ProviderError}
 * instead of looking like a short successful answer.
 */
export async function* parseAnthropicStream(response: Response, provider: string): AsyncIterable<LlmStreamChunk> {
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let stopReason: LlmStopReason = 'other';
  const absorb = (usage: z.infer<typeof AnthropicUsageSchema> | undefined): void => {
    if (!usage) return;
    if (usage.cache_read_input_tokens != null) cacheReadTokens = usage.cache_read_input_tokens;
    if (usage.cache_creation_input_tokens != null) cacheWriteTokens = usage.cache_creation_input_tokens;
    if (usage.input_tokens !== undefined) promptTokens = usage.input_tokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    if (usage.output_tokens !== undefined) completionTokens = usage.output_tokens;
  };
  for await (const frame of sseFrames(response, provider)) {
    if (frame.data === '[DONE]') continue;
    const parsed = parseFrame(frame, AnthropicFrameSchema, provider);
    switch (parsed.type) {
      case 'message_start':
        absorb(parsed.message.usage);
        break;
      case 'content_block_delta':
        if (parsed.delta.type === 'text_delta' && parsed.delta.text) yield { text: parsed.delta.text };
        break;
      case 'message_delta':
        stopReason = mapAnthropicStopReason(parsed.delta.stop_reason);
        absorb(parsed.usage);
        break;
      case 'error':
        throw anthropicStreamError(parsed.error, provider);
      case 'message_stop':
        yield {
          text: '',
          done: true,
          stopReason,
          ...(promptTokens === undefined ? {} : { promptTokens }),
          ...(completionTokens === undefined ? {} : { completionTokens }),
          ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
          ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
        };
        return;
      default:
        break;
    }
  }
  throw new ProviderError({ provider, kind: 'truncated', message: 'Anthropic stream ended before message_stop' });
}

const OpenAiChunkSchema = z.object({
  choices: z.array(z.object({
    delta: z.object({ content: z.string().nullish() }).optional(),
    finish_reason: z.string().nullish(),
  })).optional(),
  usage: z.object({
    prompt_tokens: count.optional(),
    completion_tokens: count.optional(),
    // Cached tokens are counted inside prompt_tokens and broken out here.
    prompt_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
  }).nullish(),
  error: z.object({ message: z.string().optional() }).optional(),
});

/**
 * Streams an OpenAI-compatible chat completion. Usage comes from the final
 * `include_usage` chunk; a body that ends with neither `[DONE]` nor a
 * `finish_reason` is reported as truncated.
 */
export async function* parseOpenAiStream(response: Response, provider: string): AsyncIterable<LlmStreamChunk> {
  let finishReason: string | undefined;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let finished = false;
  for await (const frame of sseFrames(response, provider)) {
    if (frame.data === '[DONE]') {
      finished = true;
      break;
    }
    const parsed = parseFrame(frame, OpenAiChunkSchema, provider);
    if (parsed.error) {
      throw new ProviderError({ provider, kind: 'server_error', message: `OpenAI stream failed: ${parsed.error.message ?? 'no detail'}` });
    }
    if (parsed.usage?.prompt_tokens !== undefined) promptTokens = parsed.usage.prompt_tokens;
    if (parsed.usage?.completion_tokens !== undefined) completionTokens = parsed.usage.completion_tokens;
    const cached = parsed.usage?.prompt_tokens_details?.cached_tokens;
    if (cached != null) cacheReadTokens = cached;
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const text = choice?.delta?.content ?? '';
    if (text) yield { text };
  }
  if (!finished && finishReason === undefined) {
    throw new ProviderError({ provider, kind: 'truncated', message: 'OpenAI stream ended before completion' });
  }
  yield {
    text: '',
    done: true,
    stopReason: finishReason === undefined ? 'end_turn' : mapOpenAiFinishReason(finishReason),
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(completionTokens === undefined ? {} : { completionTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
  };
}
