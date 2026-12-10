/**
 * HTTP cassettes: one real provider exchange (the request the router sent and
 * the raw response body it got back) recorded by `record-cassettes.ts` and
 * replayed by tests through the real router. They prove the wire parsers
 * against what the provider actually emits rather than hand-written frames.
 * Request headers, and with them the API key, are never recorded.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { assertNoSecrets } from './models.js';

const CassetteSchema = z.object({
  name: z.string().min(1),
  recordedAt: z.string().min(1),
  modelId: z.string().min(1),
  request: z.object({
    method: z.string().min(1),
    path: z.string().startsWith('/'),
    body: z.unknown(),
  }),
  response: z.object({
    status: z.number().int(),
    contentType: z.string(),
    body: z.string(),
  }),
});

/** One recorded provider HTTP exchange. */
export type Cassette = z.infer<typeof CassetteSchema>;

/** Serialises a cassette after proving it carries no credential. */
export function serializeCassette(cassette: Cassette, secrets: readonly string[]): string {
  return assertNoSecrets(`${JSON.stringify(cassette, null, 2)}\n`, secrets);
}

/** Reads and validates a cassette file. */
export function loadCassette(path: string): Cassette {
  return CassetteSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** Raised when the router's request no longer matches the recording. */
export class CassetteMismatchError extends Error {
  constructor(name: string, what: string) {
    super(`request does not match cassette ${name}: ${what}; re-record it if the change is intended`);
    this.name = 'CassetteMismatchError';
  }
}

/**
 * A `fetch` that answers the one recorded request with the recorded response.
 * A request with a different method, path or JSON body fails, so drift in
 * what the router sends is caught as well as drift in what it parses.
 */
export function cassetteFetch(cassette: Cassette): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    if (method !== cassette.request.method) throw new CassetteMismatchError(cassette.name, `method ${method}`);
    if (url.pathname !== cassette.request.path) throw new CassetteMismatchError(cassette.name, `path ${url.pathname}`);
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (JSON.stringify(body) !== JSON.stringify(cassette.request.body)) throw new CassetteMismatchError(cassette.name, 'body');
    return new Response(cassette.response.body, {
      status: cassette.response.status,
      headers: { 'content-type': cassette.response.contentType },
    });
  };
}
