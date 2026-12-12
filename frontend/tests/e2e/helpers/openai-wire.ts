import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

/**
 * The OpenAI wire-format protocol fixtures the server suite uses; see their
 * README. They are documented payloads, not model output.
 */
const FIXTURES = join(__dirname, '..', '..', '..', '..', 'packages', 'server', 'test', 'fixtures', 'openai');

/** One request the endpoint received. */
export interface WireRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** A running local OpenAI-compatible endpoint. */
export interface OpenAiWire {
  /** Origin, e.g. `http://127.0.0.1:41234`. */
  url: string;
  requests: WireRequest[];
  close(): Promise<void>;
}

/**
 * Starts an endpoint on 127.0.0.1 that answers every chat completions request
 * with the buffered protocol fixture. It stands in for an OpenAI-compatible
 * provider at the transport level, so the browser suite can drive the
 * playground's custom endpoint without any model or network access.
 */
export async function startOpenAiWire(): Promise<OpenAiWire> {
  const requests: WireRequest[] = [];
  const completion = readFileSync(join(FIXTURES, 'chat-completion.json'), 'utf8');
  const server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (piece: string) => { raw += piece; });
    request.on('end', () => {
      const path = new URL(request.url ?? '/', 'http://wire').pathname;
      requests.push({ path, headers: request.headers, body: raw ? JSON.parse(raw) as unknown : undefined });
      if (request.method === 'POST' && path === '/v1/chat/completions') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(completion);
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"not served by the fixture endpoint","type":"invalid_request_error","param":null,"code":null}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
