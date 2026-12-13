import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SseHub } from '../sse/hub.js';
import { SseServerClient } from '../sse/client.js';
import { z } from 'zod';
import { parseParams } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';

/** Prefix of the only channel family: `org:<organizationId>`. */
const ORGANIZATION_CHANNEL_PREFIX = 'org:';

/** Seconds a client refused for holding too many streams waits before retrying. */
const STREAM_LIMIT_RETRY_AFTER_SECONDS = 5;

/** The principal a stream is counted against: its credential's identity, else its user id. */
function principalKeyOf(request: FastifyRequest): string {
  const principal = request.principal;
  return principal ? `${principal.type}:${principal.id}` : `user:${request.userId ?? 'anonymous'}`;
}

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
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    if (parsedParams.data.channel !== `${ORGANIZATION_CHANNEL_PREFIX}${organizationId}`) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'channel not found' } });
    }

    // Each stream holds a socket for as long as the client wants, so one
    // credential (even a viewer's) may hold only so many, and the process only
    // so many in all.
    const release = sseHub.reserveConnection(principalKeyOf(request));
    if (!release) {
      return reply
        .code(429)
        .header('retry-after', String(STREAM_LIMIT_RETRY_AFTER_SECONDS))
        .send({ error: { code: 'TOO_MANY_STREAMS', message: 'too many open event streams; close one and retry' } });
    }

    // Take ownership of the raw response before the SSE client writes its
    // headers. Without hijacking, Fastify continues the normal reply
    // lifecycle after this handler returns and can attempt to write a second
    // response, producing ERR_HTTP_HEADERS_SENT for every subscription.
    reply.hijack();

    let client: SseServerClient;
    try {
      client = new SseServerClient(reply, crypto.randomUUID());
    } catch (error) {
      release();
      throw error;
    }
    sseHub.subscribe(organizationId, client);

    // The response's close marks the client going away; the request stream's
    // close fires as soon as its (empty) body has been read.
    const closed = (): void => {
      sseHub.unsubscribe(organizationId, client);
      release();
    };
    reply.raw.once('close', closed);
    // A client gone before the listener was attached never fires it; its slot is freed here.
    if (reply.raw.destroyed) closed();
  });
}
