import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerStoppingError } from '../application/durable-execution-service.js';
import { isDatabaseBusy } from '../db/busy.js';

const CLIENT_ERROR_STATUS = 400;
const SERVER_ERROR_STATUS = 500;
const MAX_ERROR_STATUS = 599;
/** Seconds a caller cut off by a shutdown should wait before retrying: about one restart. */
const SERVER_STOPPING_RETRY_AFTER_SECONDS = 5;
/** Status of a request refused because the database stayed locked past the busy timeout. */
const SERVICE_UNAVAILABLE_STATUS = 503;
/** Seconds a caller refused on a locked database should wait: writers hold the lock for far less. */
const DATABASE_BUSY_RETRY_AFTER_SECONDS = 1;

function isClientErrorStatus(status: number | undefined): status is number {
  return status !== undefined && status >= CLIENT_ERROR_STATUS && status < SERVER_ERROR_STATUS;
}

function isServerErrorStatus(status: number | undefined): status is number {
  return status !== undefined && status >= SERVER_ERROR_STATUS && status <= MAX_ERROR_STATUS;
}

/**
 * Installs the API's last-resort error handler, which maps an error no route
 * handled to the `{ error: { code, message } }` envelope. Errors that carry an
 * error status (4xx or 5xx) keep it; anything else, including a non-error
 * status such as 2xx or 3xx, is a 500. Only client (4xx) errors echo their
 * message: a server error's message can leak internals such as file paths,
 * hosts or SQL, so it is logged and withheld.
 *
 * A request whose statement found the database locked past the busy timeout
 * is a 503 with Retry-After: its transaction rolled back, so nothing it wrote
 * was kept and sending it again is safe.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  // The requested path is not echoed back: a reflected URL is attacker-controlled text.
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } }));
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    const status = error.statusCode;
    if (isDatabaseBusy(error)) {
      app.log.warn({ code: error.code }, 'request refused: the database stayed locked past the busy timeout');
      return reply
        .code(SERVICE_UNAVAILABLE_STATUS)
        .header('retry-after', String(DATABASE_BUSY_RETRY_AFTER_SECONDS))
        .send({ error: { code: 'DATABASE_BUSY', message: 'the database is busy; retry the request shortly' } });
    }
    if (error.name === 'NotFoundError') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
    }
    if (isClientErrorStatus(status)) {
      return reply.code(status).send({ error: { code: 'APP_ERROR', message: error.message } });
    }
    if (status === undefined && (error.message.includes('Validation') || error.message.includes('ZodError'))) {
      app.log.warn({ errorName: error.name, message: error.message }, 'request validation failed');
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    app.log.error(error);
    return reply
      .code(isServerErrorStatus(status) ? status : SERVER_ERROR_STATUS)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
}

/**
 * Answers the errors Fastify raises before routing, such as a URL that cannot
 * be decoded, with the error envelope. Pass it as the `frameworkErrors` option
 * when constructing the app: Fastify's own answer has a different shape and
 * repeats the malformed URL back to the caller.
 */
export function sendFrameworkError(error: FastifyError, _request: FastifyRequest, reply: FastifyReply): void {
  if (isClientErrorStatus(error.statusCode)) {
    void reply.code(error.statusCode).send({ error: { code: 'BAD_REQUEST', message: 'malformed request URL' } });
    return;
  }
  void reply.code(SERVER_ERROR_STATUS).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

/**
 * Answers a caller whose wait on a durable job was cut short because the
 * server is shutting down: 503 with Retry-After, and the job to follow, since
 * the job itself resumes on the next start.
 */
export function sendServerStopping(reply: FastifyReply, error: ServerStoppingError): FastifyReply {
  return reply
    .code(error.statusCode)
    .header('retry-after', String(SERVER_STOPPING_RETRY_AFTER_SECONDS))
    .send({ error: { code: 'SERVER_STOPPING', message: 'the server is restarting; the job resumes when it is back', jobId: error.jobId } });
}
