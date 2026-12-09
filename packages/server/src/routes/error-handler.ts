import type { FastifyError, FastifyInstance } from 'fastify';

/**
 * Installs the API's last-resort error handler, which maps an error no route
 * handled to the `{ error: { code, message } }` envelope. Errors that carry a
 * status keep it; anything else is a 500 whose message is withheld, because
 * an unexpected error's message can leak internals.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error.name === 'NotFoundError') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
    }
    if (error.statusCode) {
      return reply.code(error.statusCode).send({ error: { code: 'APP_ERROR', message: error.message } });
    }
    if (error.message.includes('Validation') || error.message.includes('ZodError')) {
      app.log.warn({ errorName: error.name, message: error.message }, 'request validation failed');
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    app.log.error(error);
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
}
