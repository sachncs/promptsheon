import type { FastifyInstance } from 'fastify';
import type { SseHub } from '../sse/hub.js';
import { SseServerClient } from '../sse/client.js';
import { z } from 'zod';
import { parseParams } from './validate.js';

/** Prefix of the only channel family: `org:<organizationId>`. */
const ORGANIZATION_CHANNEL_PREFIX = 'org:';

const SseChannelParamsSchema = z.object({
  channel: z.string().trim().min(1).max(255),
});

/**
 * Registers the sse HTTP routes on the Fastify app. Serves `GET /api/events/:channel`.
 *
 * The only channel is `org:<organizationId>`, the caller's own organization's
 * event stream. A request without an authenticated organization gets 401; a
 * request for any other channel gets 404, so another organization's channel is
 * indistinguishable from a missing one.
 */
export function registerSseRoutes(app: FastifyInstance, sseHub: SseHub) {
  app.get('/api/events/:channel', async (request, reply) => {
    const parsedParams = parseParams(reply, SseChannelParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const organizationId = request.orgContext?.orgId ?? request.agentOrgId;
    if (!organizationId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    if (parsedParams.data.channel !== `${ORGANIZATION_CHANNEL_PREFIX}${organizationId}`) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'channel not found' } });
    }

    // Take ownership of the raw response before the SSE client writes its
    // headers. Without hijacking, Fastify continues the normal reply
    // lifecycle after this handler returns and can attempt to write a second
    // response, producing ERR_HTTP_HEADERS_SENT for every subscription.
    reply.hijack();

    const client = new SseServerClient(reply, crypto.randomUUID());
    sseHub.subscribe(organizationId, client);

    // The response's close marks the client going away; the request stream's
    // close fires as soon as its (empty) body has been read.
    reply.raw.once('close', () => {
      sseHub.unsubscribe(organizationId, client);
    });
  });
}
