import type { z } from 'zod';
import type { FastifyReply } from 'fastify';
import { NotFoundError } from '@promptsheon/shared';
import { validateResolvedOutboundUrl, type OutboundUrlPolicy } from '../security/outbound-url.js';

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

/**
 * Checks a URL a caller supplied for the server to call, such as a custom
 * provider's base URL, against the outbound policy, so a request cannot point
 * the server at a private or local address. Replies 422 `OUTBOUND_URL_BLOCKED`
 * and returns false when it is refused; an absent URL is allowed.
 */
export async function allowCallerUrl(reply: FastifyReply, url: string | undefined, policy: OutboundUrlPolicy): Promise<boolean> {
  if (url === undefined) return true;
  const checked = await validateResolvedOutboundUrl(url, policy);
  if (checked.ok) return true;
  await reply.code(422).send({ error: { code: 'OUTBOUND_URL_BLOCKED', message: `baseUrl refused: ${checked.reason}` } });
  return false;
}
