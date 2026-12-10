import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LlmProviderSchema } from '@promptsheon/shared';
import type { Gateway, GatewayCallOptions, GatewayStreamChunk } from '../llm/gateway.js';
import type { LlmStopReason } from '../llm/completion-types.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { statusCodeOf } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const MessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.union([
    z.string().max(64_000),
    z.array(z.object({ type: z.string(), text: z.string().optional() })).max(256),
  ]),
});

const ChatCompletionSchema = z.object({
  model: z.string().min(1).max(120),
  messages: z.array(MessageSchema).min(1).max(256),
  temperature: z.coerce.number().min(0).max(2).default(0.7),
  stream: z.boolean().default(false),
  provider: LlmProviderSchema.default('openai'),
}).strict();

type ChatMessage = z.infer<typeof MessageSchema>;

function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content.map((part) => part.text ?? '').join('');
}

function toPrompt(messages: ChatMessage[]): string {
  return messages
    .map((message) => `${message.role}: ${messageText(message)}`)
    .join('\n');
}

function actorOf(request: { userId?: string }): string {
  return request.userId ?? 'unscoped';
}

/** Ledger capability OpenAI-compatible gateway spend is booked under. */
const OPENAI_GATEWAY_CAPABILITY = 'openai-gateway';

/** Rate-limit actor, cache namespace and billing target of a chat-completions request by `organizationId`. */
function callOptionsOf(request: { userId?: string }, organizationId: string): GatewayCallOptions {
  return {
    actorId: actorOf(request),
    scopeId: `${organizationId}:${actorOf(request)}`,
    organizationId,
    capabilityId: OPENAI_GATEWAY_CAPABILITY,
  };
}

/** Translates a provider-neutral stop reason into the OpenAI `finish_reason` vocabulary. */
function finishReasonOf(stopReason: LlmStopReason | undefined): 'stop' | 'length' | 'content_filter' {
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

function responseBody(input: {
  model: string;
  result: Awaited<ReturnType<Gateway['complete']>>;
}): Record<string, unknown> {
  return {
    id: `chatcmpl-${input.result.cacheHit ? 'cache' : 'gateway'}-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: input.model,
    choices: [{ index: 0, message: { role: 'assistant', content: input.result.content }, finish_reason: finishReasonOf(input.result.stopReason) }],
    usage: {
      prompt_tokens: input.result.promptTokens,
      completion_tokens: input.result.completionTokens,
      total_tokens: input.result.promptTokens + input.result.completionTokens,
    },
    promptsheon: {
      provider: input.result.provider,
      cache_hit: input.result.cacheHit,
      latency_ms: input.result.latencyMs,
      cost_usd: input.result.costUsd,
      // The usage block above is a character estimate when the provider reported none.
      usage_estimated: input.result.usageEstimated,
    },
  };
}

/**
 * Writes the stream as OpenAI SSE events. The first chunk is read by the
 * caller before any header is sent, so a refusal can still answer with JSON.
 */
async function sendStream(
  reply: { type(value: string): unknown; raw: { setHeader(name: string, value: string): void; write(payload: string): boolean; end(): void } },
  firstChunk: GatewayStreamChunk,
  rest: AsyncIterator<GatewayStreamChunk>,
  input: { id: string; created: number; model: string },
): Promise<unknown> {
  reply.raw.setHeader('content-type', 'text/event-stream; charset=utf-8');
  let first = true;
  const chunks = async function* (): AsyncIterable<GatewayStreamChunk> {
    yield firstChunk;
    for (let next = await rest.next(); !next.done; next = await rest.next()) yield next.value;
  };
  for await (const chunk of chunks()) {
    const payload = {
      id: input.id,
      object: 'chat.completion.chunk',
      created: input.created,
      model: input.model,
      choices: [{ index: 0, delta: { ...(first ? { role: 'assistant' } : {}), content: chunk.text }, finish_reason: chunk.done ? finishReasonOf(chunk.stopReason) : null }],
    };
    first = false;
    reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
  reply.raw.write('data: [DONE]\n\n');
  reply.raw.end();
  return reply;
}

/**
 * OpenAI-compatible gateway endpoint used by framework integrations. Spend is
 * billed to the caller's organization under the cost caps. A caller with no
 * organization answers 401 `NO_ORG_CONTEXT`; a refused call answers 402
 * `COST_CAP_EXCEEDED`, before any stream starts.
 */
export function registerOpenAiGatewayRoutes(app: FastifyInstance, deps: { gateway: Gateway }): void {
  app.post('/v1/chat/completions', async (request, reply) => {
    const parsed = ChatCompletionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } });
    }

    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return reply;
    const callOptions = callOptionsOf(request, organizationId);
    let stream: { first: GatewayStreamChunk; rest: AsyncIterator<GatewayStreamChunk> } | undefined;
    try {
      if (parsed.data.stream) {
        const rest = deps.gateway.stream(
          { prompt: toPrompt(parsed.data.messages), model: parsed.data.model, provider: parsed.data.provider, temperature: parsed.data.temperature, stream: true },
          callOptions,
        )[Symbol.asyncIterator]();
        const first = await rest.next();
        if (!first.done) stream = { first: first.value, rest };
      } else {
        const result = await deps.gateway.complete(
          { prompt: toPrompt(parsed.data.messages), model: parsed.data.model, provider: parsed.data.provider, temperature: parsed.data.temperature },
          callOptions,
        );
        return reply.send(responseBody({ model: parsed.data.model, result }));
      }
    } catch (error) {
      if (error instanceof CostCapExceededError) {
        request.log.warn({ reason: error.reason }, 'OpenAI-compatible gateway request refused by the cost caps');
        return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      }
      const status = statusCodeOf(error, 502);
      request.log.error({ err: error, status }, 'OpenAI-compatible gateway request failed');
      return reply.code(status).send({
        error: {
          code: status === 429 ? 'RATE_LIMITED' : 'PROVIDER_ERROR',
          message: status === 429 ? 'The provider rate limit was reached.' : 'The provider request failed.',
        },
      });
    }
    const id = `chatcmpl-gateway-${Date.now()}`;
    const input = { id, created: Math.floor(Date.now() / 1000), model: parsed.data.model };
    if (!stream) return sendStream(reply, { text: '', done: true, provider: parsed.data.provider, model: parsed.data.model, cacheHit: false }, emptyIterator(), input);
    return sendStream(reply, stream.first, stream.rest, input);
  });
}

function emptyIterator(): AsyncIterator<GatewayStreamChunk> {
  return { next: () => Promise.resolve({ done: true, value: undefined }) };
}
