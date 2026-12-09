import type { z } from 'zod';
import type { FastifyReply } from 'fastify';
import { NotFoundError } from '@promptsheon/shared';

/** Successful validation result carrying the parsed data. */
export interface Parsed<T> {
  ok: true;
  data: T;
}
/** Failed validation; the 422 response has already been sent. */
export interface Failed {
  ok: false;
}

/**
 * Validates a request body with a Zod schema. On failure sends `422 VALIDATION_ERROR` and returns
 * `{ ok: false }`, so the handler must return immediately.
 */
export function parseBody<S extends z.ZodTypeAny>(
  reply: FastifyReply,
  schema: S,
  body: unknown,
): Parsed<z.infer<S>> | Failed {
  return parse(reply, schema, body);
}

/** Validates a query string with a Zod schema, with the same contract as {@link parseBody}. */
export function parseQuery<S extends z.ZodTypeAny>(
  reply: FastifyReply,
  schema: S,
  query: unknown,
): Parsed<z.infer<S>> | Failed {
  return parse(reply, schema, query);
}

/** Validate route parameters with the same response contract as bodies and queries. */
export function parseParams<S extends z.ZodTypeAny>(
  reply: FastifyReply,
  schema: S,
  params: unknown,
): Parsed<z.infer<S>> | Failed {
  return parse(reply, schema, params);
}

/** Send the repository-wide not-found response for an application resource. */
export function sendNotFound(reply: FastifyReply, resource: string, id: string): FastifyReply {
  const error = new NotFoundError(resource, id);
  return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
}

/** Return a valid HTTP status carried by an unknown application error. */
export function statusCodeOf(error: unknown, fallback: number): number {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return fallback;
  const statusCode = error.statusCode;
  return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
    ? statusCode
    : fallback;
}

function parse<S extends z.ZodTypeAny>(
  reply: FastifyReply,
  schema: S,
  input: unknown,
): Parsed<z.infer<S>> | Failed {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, data: result.data };
  reply.log.warn({ issues: result.error.issues }, 'request schema validation failed');
  reply.code(422).send({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      issues: result.error.issues,
    },
  });
  return { ok: false };
}
