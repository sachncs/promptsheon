import type { FastifyRequest } from 'fastify';

/** `Prefer` value asking to be answered once work is started, not when it ends (RFC 7240). */
const RESPOND_ASYNC = /(?:^|,)\s*respond-async\s*(?:,|;|$)/i;

/**
 * Whether the caller sent `Prefer: respond-async`: it wants a 202 with the
 * started work to follow, rather than to wait for the work to end.
 */
export function prefersRespondAsync(request: FastifyRequest): boolean {
  const prefer = request.headers['prefer'];
  return typeof prefer === 'string' && RESPOND_ASYNC.test(prefer);
}
