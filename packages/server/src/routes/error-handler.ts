import type { FastifyError, FastifyInstance } from 'fastify';

const SERVER_ERROR_STATUS = 500;

/**
 * Installs the API's last-resort error handler, which maps an error no route
 * handled to the `{ error: { code, message } }` envelope. Errors that carry a
 * status keep it; anything else is a 500. Only client (4xx) errors echo their
 * message: a server error's message can leak internals such as file paths,
 * hosts or SQL, so it is logged and withheld.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    const status = error.statusCode;
    if (error.name === 'NotFoundError') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
    }
    if (status !== undefined && status < SERVER_ERROR_STATUS) {
      return reply.code(status).send({ error: { code: 'APP_ERROR', message: error.message } });
    }
    if (status === undefined && (error.message.includes('Validation') || error.message.includes('ZodError'))) {
      app.log.warn({ errorName: error.name, message: error.message }, 'request validation failed');
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    app.log.error(error);
    return reply
      .code(status ?? SERVER_ERROR_STATUS)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
}
