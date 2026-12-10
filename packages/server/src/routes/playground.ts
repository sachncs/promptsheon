import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Gateway, GatewayCallOptions, GatewayRequest } from '../llm/gateway.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { allowCallerUrl, parseBody, statusCodeOf } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import type { OutboundUrlPolicy } from '../security/outbound-url.js';

const CompleteSchema = z.object({
  prompt: z.string().min(1).max(64_000),
  model: z.string().min(1).max(120),
  provider: z.enum(['openai', 'anthropic', 'bedrock', 'custom', 'simulated']),
  temperature: z.coerce.number().min(0).max(2).default(0.7),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).optional(),
  signal: z.unknown().optional(),
});

const SweepVariantSchema = z.object({
  prompt: z.string().min(1).max(64_000),
  temperature: z.coerce.number().min(0).max(2).default(0.7),
});

const SweepSchema = z.object({
  base: z.object({
    prompt: z.string().min(1).max(64_000),
    model: z.string().min(1).max(120),
    provider: z.enum(['openai', 'anthropic', 'bedrock', 'custom', 'simulated']),
    baseUrl: z.string().url().optional(),
    apiKey: z.string().min(1).optional(),
  }),
  variants: z.array(SweepVariantSchema).min(1).max(10),
});

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'unscoped';
}

/** Ledger capability playground spend is booked under. */
const PLAYGROUND_CAPABILITY = 'playground';

/** Rate-limit actor, cache namespace and billing target of a playground request by `organizationId`. */
function callOptionsOf(request: FastifyRequest, organizationId: string): GatewayCallOptions {
  return {
    actorId: actorOf(request),
    scopeId: `${organizationId}:${actorOf(request)}`,
    organizationId,
    capabilityId: PLAYGROUND_CAPABILITY,
  };
}

/**
 * Playground routes — non-mutating surface for prompt iteration.
 *   POST /api/playground/complete — fire one prompt against the
 *     gateway; cache hits are returned for free.
 *   POST /api/playground/sweep — fire N variants (different
 *     temperatures or prompt edits) and return side-by-side.
 *
 * Both endpoints run as the calling actor for rate-limit purposes and bill
 * the caller's organization, under the cost caps even when the caller
 * supplies its own `apiKey` (the caps are an organization policy). A caller
 * with no organization answers 401 `NO_ORG_CONTEXT`; a refused call answers
 * 402. A caller-supplied `baseUrl` must pass `outboundPolicy`.
 */
export function registerPlaygroundRoutes(app: FastifyInstance, deps: { gateway: Gateway; outboundPolicy: OutboundUrlPolicy }) {
  app.post('/api/playground/complete', async (request, reply) => {
    const parsed = parseBody(reply, CompleteSchema, request.body);
    if (!parsed.ok) return;
    const data = parsed.data;
    if (!(await allowCallerUrl(reply, data.baseUrl, deps.outboundPolicy))) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const gwRequest: GatewayRequest = {
      prompt: data.prompt,
      model: data.model,
      provider: data.provider,
      temperature: data.temperature,
    };
    if (data.baseUrl) gwRequest.baseUrl = data.baseUrl;
    if (data.apiKey) gwRequest.apiKey = data.apiKey;
    try {
      const result = await deps.gateway.complete(gwRequest, callOptionsOf(request, organizationId));
      return reply.send(result);
    } catch (err) {
      if (err instanceof CostCapExceededError) {
        request.log.warn({ reason: err.reason }, 'playground completion refused by the cost caps');
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      const status = statusCodeOf(err, 502);
      request.log.error({ err, status }, 'playground provider request failed');
      return reply.code(status).send({
        error: {
          code: status === 429 ? 'RATE_LIMITED' : 'PROVIDER_ERROR',
          message: status === 429 ? 'The provider rate limit was reached.' : 'The provider request failed.',
        },
      });
    }
  });

  app.post('/api/playground/sweep', async (request, reply) => {
    const parsed = parseBody(reply, SweepSchema, request.body);
    if (!parsed.ok) return;
    const { base, variants } = parsed.data;
    if (!(await allowCallerUrl(reply, base.baseUrl, deps.outboundPolicy))) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const callOptions = callOptionsOf(request, organizationId);
    const results = await Promise.allSettled(
      variants.map((v) =>
        deps.gateway.complete(
          {
            prompt: v.prompt,
            model: base.model,
            provider: base.provider,
            temperature: v.temperature,
            ...(base.baseUrl ? { baseUrl: base.baseUrl } : {}),
            ...(base.apiKey ? { apiKey: base.apiKey } : {}),
          },
          callOptions,
        ),
      ),
    );
    return reply.send({
      base: { model: base.model, provider: base.provider },
      variants: results.map((r, i) => ({
        variant: variants[i],
        status: r.status,
        value: r.status === 'fulfilled' ? r.value : undefined,
        error: r.status === 'rejected' ? variantError(r.reason) : undefined,
      })),
    });
  });
}

/** Message for a failed sweep variant; a cost-cap refusal says so rather than blaming the provider. */
function variantError(reason: unknown): string {
  return reason instanceof CostCapExceededError ? reason.message : 'The provider request failed.';
}
