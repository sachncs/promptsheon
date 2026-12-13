import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Headers every API response carries. The API serves JSON, text metrics and
 * event streams, never a page, so the browser is told not to sniff a type, not
 * to render a response in a frame, to load nothing a response might reference,
 * and not to cache or leak the URL of a response that can hold tenant data.
 * A route that sets one of these itself (metrics' `cache-control`, the
 * gateway's stream headers) keeps its own value, because route headers are
 * written after this hook.
 */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

/** `onRequest` hook that sets {@link API_SECURITY_HEADERS} on every reply. */
export async function setApiSecurityHeaders(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.headers(API_SECURITY_HEADERS);
}
