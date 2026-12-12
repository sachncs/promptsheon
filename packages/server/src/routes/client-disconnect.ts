import type { FastifyReply } from 'fastify';

/**
 * Returns a signal that aborts when the client goes away before the response
 * has been fully written. The request stream's `close` event cannot be used:
 * Node emits it as soon as the request body has been consumed, long before the
 * client disconnects, so it would either cancel every run or (once already
 * emitted) never cancel at all.
 */
export function abortOnClientDisconnect(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const abortIfUnfinished = (): void => {
    if (!reply.raw.writableFinished && !controller.signal.aborted) controller.abort();
  };
  reply.raw.once('close', abortIfUnfinished);
  if (reply.raw.destroyed) abortIfUnfinished();
  return controller.signal;
}
