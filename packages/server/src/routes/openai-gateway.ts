import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LlmProviderSchema, type LlmProvider } from '@promptsheon/shared';
import type { Gateway, GatewayCallOptions, GatewayRequest, GatewayResponse, GatewayStreamChunk } from '../llm/gateway.js';
import { estimateTokens, type ChatTurn, type LlmStopReason } from '../llm/completion-types.js';
import { ProviderError } from '../llm/provider-error.js';
import { PRICE_TABLE_VERSION, pricedModelIds } from '../llm/pricing.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import { abortOnClientDisconnect } from './client-disconnect.js';
import { statusCodeOf } from './validate.js';

/**
 * The OpenAI Chat Completions surface of the gateway, for clients and
 * framework integrations written against the OpenAI API.
 *
 * Supported: text conversations (system, developer, user and assistant
 * messages), `temperature`, `max_tokens` / `max_completion_tokens`, buffered
 * and SSE-streamed answers with `stream_options.include_usage`, and
 * `GET /v1/models`. Tools, sampling controls other than temperature, stop
 * sequences, multiple choices and non-text content are refused with a 422
 * naming the parameter rather than silently ignored. `provider` is a
 * Promptsheon extension; without it the server's configured provider answers.
 *
 * Error bodies keep the repository's `{ error: { code, message } }` and add
 * the OpenAI `type` and `param` fields, so OpenAI clients raise typed errors.
 */

const MAX_MESSAGE_CHARS = 64_000;
const MAX_MESSAGES = 256;

const TextPartSchema = z.object({ type: z.literal('text'), text: z.string().max(MAX_MESSAGE_CHARS) }).strict();
const ContentSchema = z.union([z.string().max(MAX_MESSAGE_CHARS), z.array(TextPartSchema).min(1).max(MAX_MESSAGES)]);
const messageOf = <R extends string>(role: R) =>
  z.object({ role: z.literal(role), content: ContentSchema, name: z.string().max(64).optional() }).strict();

const MessageSchema = z.discriminatedUnion('role', [
  messageOf('system'),
  messageOf('developer'),
  messageOf('user'),
  messageOf('assistant'),
]);

/**
 * OpenAI parameters the gateway cannot honour, with the values that mean
 * "not used". Any other value is refused: ignoring it would answer a
 * different request than the one sent.
 */
const NEUTRAL_VALUES = {
  top_p: [1],
  frequency_penalty: [0],
  presence_penalty: [0],
  n: [1],
  stop: [],
  tools: [],
  tool_choice: ['none'],
  logprobs: [false],
} as const satisfies Record<string, readonly unknown[]>;

type UnsupportedParameter = keyof typeof NEUTRAL_VALUES;

const UNSUPPORTED_PARAMETERS = Object.keys(NEUTRAL_VALUES).filter((name): name is UnsupportedParameter => name in NEUTRAL_VALUES);

const ChatCompletionRequestSchema = z.object({
  model: z.string().min(1).max(120),
  messages: z.array(MessageSchema).min(1).max(MAX_MESSAGES),
  /** Promptsheon extension: the provider to route to; defaults to the configured one. */
  provider: LlmProviderSchema.optional(),
  temperature: z.number().min(0).max(2).nullish(),
  max_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).strict().nullish(),
  /** End-user identifier; accepted for compatibility, the authenticated caller is what is recorded. */
  user: z.string().max(256).optional(),
  response_format: z.object({ type: z.literal('text') }).strict().optional(),
  top_p: z.unknown().optional(),
  frequency_penalty: z.unknown().optional(),
  presence_penalty: z.unknown().optional(),
  n: z.unknown().optional(),
  stop: z.unknown().optional(),
  tools: z.unknown().optional(),
  tool_choice: z.unknown().optional(),
  logprobs: z.unknown().optional(),
}).strict().superRefine((body, context) => {
  for (const name of UNSUPPORTED_PARAMETERS) {
    if (!isNeutral(body[name], NEUTRAL_VALUES[name])) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: `${name} is not supported by the gateway; omit it` });
    }
  }
  if (!body.messages.some((message) => message.role === 'user' || message.role === 'assistant')) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['messages'], message: 'at least one user or assistant message is required' });
  }
  if (body.max_tokens != null && body.max_completion_tokens != null && body.max_tokens !== body.max_completion_tokens) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['max_tokens'], message: 'max_tokens and max_completion_tokens disagree; send one' });
  }
});

type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;
type ChatMessage = z.infer<typeof MessageSchema>;

/** OpenAI's default sampling temperature, used when the request names none. */
const DEFAULT_TEMPERATURE = 1;

/** Ledger capability OpenAI-compatible gateway spend is booked under. */
const OPENAI_GATEWAY_CAPABILITY = 'openai-gateway';

/** Unix time the listed models are dated with: when their prices were last verified. */
const MODELS_CREATED = Math.floor(Date.parse(PRICE_TABLE_VERSION) / 1000);

function isNeutral(value: unknown, neutral: readonly unknown[]): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0 && neutral.length === 0;
  return neutral.includes(value);
}

function textOf(message: ChatMessage): string {
  return typeof message.content === 'string' ? message.content : message.content.map((part) => part.text).join('');
}

/**
 * The gateway request for a chat: system and developer messages become the
 * system instructions, in order; user and assistant messages become the
 * turns. `prompt` is every text joined, what token estimates are made from.
 */
function gatewayRequestOf(body: ChatCompletionRequest, provider: LlmProvider, signal: AbortSignal): GatewayRequest {
  const instructions = body.messages.filter((message) => message.role === 'system' || message.role === 'developer').map(textOf);
  const turns: ChatTurn[] = body.messages.flatMap((message) =>
    message.role === 'user' || message.role === 'assistant' ? [{ role: message.role, content: textOf(message) }] : []);
  const system = instructions.length > 0 ? instructions.join('\n\n') : undefined;
  const maxTokens = body.max_completion_tokens ?? body.max_tokens ?? undefined;
  return {
    prompt: [...instructions, ...turns.map((turn) => turn.content)].join('\n\n'),
    turns,
    ...(system === undefined ? {} : { system }),
    model: body.model,
    provider,
    temperature: body.temperature ?? DEFAULT_TEMPERATURE,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    signal,
  };
}

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'unscoped';
}

/** Rate-limit actor, cache namespace and billing target of a chat-completions request by `organizationId`. */
function callOptionsOf(request: FastifyRequest, organizationId: string): GatewayCallOptions {
  return {
    actorId: actorOf(request),
    scopeId: `${organizationId}:${actorOf(request)}`,
    organizationId,
    capabilityId: OPENAI_GATEWAY_CAPABILITY,
  };
}

/** The OpenAI `finish_reason` vocabulary. */
type FinishReason = 'stop' | 'length' | 'content_filter';

/** Translates a provider-neutral stop reason into the OpenAI `finish_reason` vocabulary. */
function finishReasonOf(stopReason: LlmStopReason | undefined): FinishReason {
  switch (stopReason) {
    case 'max_tokens':
      return 'length';
    case 'refusal':
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/** OpenAI error `type` values the gateway answers with. */
type OpenAiErrorType = 'invalid_request_error' | 'insufficient_quota' | 'rate_limit_error' | 'api_error';

/** An error answer: the repository's code and message plus OpenAI's type and param. */
interface GatewayFailure {
  status: number;
  code: string;
  message: string;
  type: OpenAiErrorType;
  param?: string;
}

function errorBody(failure: GatewayFailure): { error: { code: string; message: string; type: OpenAiErrorType; param: string | null } } {
  return { error: { code: failure.code, message: failure.message, type: failure.type, param: failure.param ?? null } };
}

function validationFailure(error: z.ZodError): GatewayFailure {
  const issue = error.issues[0];
  const param = issue && issue.path.length > 0 ? issue.path.join('.') : undefined;
  return {
    status: 422,
    code: 'VALIDATION_ERROR',
    message: error.issues.map((entry) => (entry.path.length > 0 ? `${entry.path.join('.')}: ${entry.message}` : entry.message)).join('; '),
    type: 'invalid_request_error',
    ...(param === undefined ? {} : { param }),
  };
}

/**
 * Maps a failed gateway call to the answer the caller gets. Upstream
 * statuses are not passed through: a provider's 401 means the server's
 * provider key is wrong, not the caller's, so it is a 502.
 */
function failureOf(error: unknown): GatewayFailure {
  if (error instanceof CostCapExceededError) {
    return { status: error.statusCode, code: error.code, message: error.message, type: 'insufficient_quota' };
  }
  if (error instanceof ProviderError) {
    switch (error.kind) {
      case 'rate_limited':
        return { status: 429, code: 'RATE_LIMITED', message: 'The provider rate limit was reached.', type: 'rate_limit_error' };
      case 'configuration':
        // Built by the router from its own checks (missing key, unpriced model), never from provider output.
        return { status: 400, code: 'PROVIDER_NOT_CONFIGURED', message: error.message, type: 'invalid_request_error' };
      case 'client_error':
        return { status: 400, code: 'PROVIDER_REJECTED_REQUEST', message: 'The provider rejected the request.', type: 'invalid_request_error' };
      case 'auth':
        return { status: 502, code: 'PROVIDER_AUTH_FAILED', message: 'The provider rejected the server\'s credentials.', type: 'api_error' };
      default:
        return { status: 502, code: 'PROVIDER_ERROR', message: 'The provider request failed.', type: 'api_error' };
    }
  }
  if (statusCodeOf(error, 502) === 429) {
    return { status: 429, code: 'RATE_LIMITED', message: 'The request rate limit was reached.', type: 'rate_limit_error' };
  }
  return { status: 502, code: 'PROVIDER_ERROR', message: 'The provider request failed.', type: 'api_error' };
}

function logFailure(request: FastifyRequest, error: unknown, failure: GatewayFailure): void {
  if (error instanceof CostCapExceededError) {
    request.log.warn({ reason: error.reason }, 'OpenAI-compatible gateway request refused by the cost caps');
  } else {
    request.log.error({ err: error, status: failure.status }, 'OpenAI-compatible gateway request failed');
  }
}

function completionId(): string {
  return `chatcmpl-${randomUUID()}`;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function usageOf(promptTokens: number, completionTokens: number): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
}

function completionBody(result: GatewayResponse): Record<string, unknown> {
  return {
    id: completionId(),
    object: 'chat.completion',
    created: nowSeconds(),
    model: result.model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: result.content, refusal: null },
      logprobs: null,
      finish_reason: finishReasonOf(result.stopReason),
    }],
    usage: usageOf(result.promptTokens, result.completionTokens),
    promptsheon: {
      provider: result.provider,
      cache_hit: result.cacheHit,
      latency_ms: result.latencyMs,
      cost_usd: result.costUsd,
      // The usage block above is a character estimate when the provider reported none.
      usage_estimated: result.usageEstimated,
    },
  };
}

/**
 * A refusal is an answer in the OpenAI API: an empty message with
 * `finish_reason: content_filter`, billed with what the provider charged.
 */
function refusalResult(error: ProviderError, request: GatewayRequest): GatewayResponse {
  return {
    content: '',
    provider: error.provider,
    model: request.model,
    promptTokens: error.billed?.promptTokens ?? 0,
    completionTokens: error.billed?.completionTokens ?? 0,
    costUsd: error.billed?.costUsd ?? 0,
    stopReason: 'refusal',
    cacheHit: false,
    latencyMs: 0,
    usageEstimated: error.billed === undefined,
  };
}

/** Headers set on the reply by hooks (CORS, request id), kept when the raw stream takes over. */
function replyHeaders(reply: FastifyReply): Record<string, string | number | string[]> {
  const headers: Record<string, string | number | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) headers[name] = value;
  }
  return headers;
}

/** The identity every chunk of one streamed completion repeats. */
interface StreamIdentity {
  id: string;
  created: number;
  model: string;
}

function sseEvent(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** A `chat.completion.chunk` with the given choices (and usage), fields in OpenAI's order. */
function chunkOf(identity: StreamIdentity, choices: unknown[], usage?: ReturnType<typeof usageOf>): Record<string, unknown> {
  return { id: identity.id, object: 'chat.completion.chunk', created: identity.created, model: identity.model, choices, ...(usage ? { usage } : {}) };
}

function chunkEvent(identity: StreamIdentity, delta: Record<string, unknown>, finishReason: FinishReason | null): string {
  return sseEvent(chunkOf(identity, [{ index: 0, delta, logprobs: null, finish_reason: finishReason }]));
}

/**
 * Writes a streamed completion as OpenAI server-sent events: chunks of
 * `delta` content, a final chunk carrying `finish_reason`, a usage chunk with
 * empty `choices` when `include_usage` was asked for, then `data: [DONE]`.
 * The first gateway chunk was read before this is called, so a refusal before
 * any output still answered with a JSON error. A failure after the headers
 * went out is reported as an `error` event and the stream ends without
 * `[DONE]`, so a client cannot mistake a partial answer for a complete one.
 * A client that disconnects aborts the provider call.
 */
async function writeStream(
  request: FastifyRequest,
  reply: FastifyReply,
  first: IteratorResult<GatewayStreamChunk>,
  rest: AsyncIterator<GatewayStreamChunk>,
  input: { model: string; prompt: string; includeUsage: boolean; signal: AbortSignal },
): Promise<void> {
  const identity: StreamIdentity = { id: completionId(), created: nowSeconds(), model: input.model };
  reply.hijack();
  reply.raw.writeHead(200, {
    ...replyHeaders(reply),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
  });
  let roleSent = false;
  let content = '';
  let final: GatewayStreamChunk | undefined;
  try {
    for (let next = first; !next.done; next = await rest.next()) {
      const chunk = next.value;
      content += chunk.text;
      if (chunk.text || !roleSent) {
        reply.raw.write(chunkEvent(identity, { ...(roleSent ? {} : { role: 'assistant' }), content: chunk.text }, null));
        roleSent = true;
      }
      // Read on past the final chunk: the gateway books the call's cost when its stream ends.
      if (chunk.done) final = chunk;
    }
    if (!roleSent) reply.raw.write(chunkEvent(identity, { role: 'assistant', content: '' }, null));
    reply.raw.write(chunkEvent(identity, {}, finishReasonOf(final?.stopReason)));
    if (input.includeUsage) {
      // Estimated from characters, as the gateway books it, when the provider reported no usage.
      const usage = usageOf(final?.promptTokens ?? estimateTokens(input.prompt), final?.completionTokens ?? estimateTokens(content));
      reply.raw.write(sseEvent(chunkOf(identity, [], usage)));
    }
    reply.raw.write('data: [DONE]\n\n');
  } catch (error) {
    if (input.signal.aborted) {
      request.log.info('OpenAI-compatible gateway stream cancelled by the client');
    } else {
      const failure = failureOf(error);
      logFailure(request, error, failure);
      reply.raw.write(sseEvent(errorBody(failure)));
    }
  } finally {
    reply.raw.end();
  }
}

/**
 * Registers the OpenAI-compatible gateway: `POST /v1/chat/completions` and
 * `GET /v1/models`. Completions are billed to the caller's organization
 * under the cost caps and booked under the `openai-gateway` capability. A
 * caller with no organization answers 401 `NO_ORG_CONTEXT`; a refused call
 * answers 402 `COST_CAP_EXCEEDED`, before any stream starts.
 */
export function registerOpenAiGatewayRoutes(
  app: FastifyInstance,
  deps: {
    gateway: Pick<Gateway, 'complete' | 'stream'>;
    /** Provider for requests that name none: the server's configured provider. */
    defaultProvider: () => LlmProvider;
  },
): void {
  app.post('/v1/chat/completions', async (request, reply) => {
    const parsed = ChatCompletionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const failure = validationFailure(parsed.error);
      return reply.code(failure.status).send(errorBody(failure));
    }
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return reply;
    const body = parsed.data;
    const signal = abortOnClientDisconnect(reply);
    const gatewayRequest = gatewayRequestOf(body, body.provider ?? deps.defaultProvider(), signal);
    const callOptions = callOptionsOf(request, organizationId);

    if (body.stream) {
      const iterator = deps.gateway.stream({ ...gatewayRequest, stream: true }, callOptions)[Symbol.asyncIterator]();
      let first: IteratorResult<GatewayStreamChunk>;
      try {
        first = await iterator.next();
      } catch (error) {
        const failure = failureOf(error);
        logFailure(request, error, failure);
        return reply.code(failure.status).send(errorBody(failure));
      }
      await writeStream(request, reply, first, iterator, {
        model: first.done ? body.model : first.value.model,
        prompt: gatewayRequest.prompt,
        includeUsage: body.stream_options?.include_usage === true,
        signal,
      });
      return reply;
    }

    try {
      return reply.send(completionBody(await deps.gateway.complete(gatewayRequest, callOptions)));
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'refusal') {
        return reply.send(completionBody(refusalResult(error, gatewayRequest)));
      }
      const failure = failureOf(error);
      logFailure(request, error, failure);
      return reply.code(failure.status).send(errorBody(failure));
    }
  });

  app.get('/v1/models', async (_request, reply) => {
    return reply.send({
      object: 'list',
      data: pricedModelIds().map((id) => ({ id, object: 'model', created: MODELS_CREATED, owned_by: 'promptsheon' })),
    });
  });
}
