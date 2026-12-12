import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

/** Directory of the OpenAI wire-format protocol fixtures; see its README. */
const FIXTURES = fileURLToPath(new URL('../fixtures/openai/', import.meta.url));

/** The bytes of one protocol fixture. */
export function openAiFixture(name: string): string {
  return readFileSync(`${FIXTURES}${name}`, 'utf8');
}

/** One request the local endpoint received. */
export interface WireRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The parsed JSON body, or undefined for a bodiless request. */
  readonly body: unknown;
}

/** How the endpoint answers the next request. */
export interface WireAnswer {
  /** Fixture file to send; omitted for an empty body. */
  readonly fixture?: string;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Wait this long before sending the status line; a client that disconnects ends the wait. */
  readonly delayMs?: number;
  /**
   * Send the body in this many pieces with `pieceDelayMs` between them, to
   * exercise incremental parsing and cancellation mid-body.
   */
  readonly pieces?: number;
  readonly pieceDelayMs?: number;
}

/** A running local endpoint that answers in the OpenAI wire format from fixtures. */
export interface OpenAiWire {
  /** Origin, e.g. `http://127.0.0.1:41234`; OpenAI-style clients add `/v1/...`. */
  readonly url: string;
  readonly requests: WireRequest[];
  /** Queues the answer to the next request; with none queued, requests get a 500. */
  answer(answer: WireAnswer): void;
  /** Resolves when the client of the request in flight closes its connection. */
  disconnected(): Promise<void>;
  close(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function contentTypeOf(fixture: string | undefined): string {
  return fixture?.endsWith('.sse') ? 'text/event-stream' : 'application/json';
}

async function send(response: ServerResponse, answer: WireAnswer, closed: () => boolean): Promise<void> {
  if (answer.delayMs) await sleep(answer.delayMs);
  if (closed()) return;
  const body = answer.fixture === undefined ? '' : openAiFixture(answer.fixture);
  response.writeHead(answer.status ?? 200, { 'content-type': contentTypeOf(answer.fixture), ...answer.headers });
  const pieces = Math.max(1, answer.pieces ?? 1);
  const size = Math.ceil(body.length / pieces);
  for (let start = 0; start < body.length; start += size) {
    if (closed()) return;
    response.write(body.slice(start, start + size));
    if (answer.pieceDelayMs && start + size < body.length) await sleep(answer.pieceDelayMs);
  }
  response.end();
}

/**
 * Starts an HTTP endpoint on 127.0.0.1 that records every request and answers
 * each with the next queued {@link WireAnswer}. It is a transport stand-in
 * for an OpenAI-compatible provider serving documented protocol fixtures,
 * not a model: it never looks at what was asked.
 */
export async function startOpenAiWire(): Promise<OpenAiWire> {
  const requests: WireRequest[] = [];
  const answers: WireAnswer[] = [];
  const disconnectWaiters: Array<() => void> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (piece: string) => { raw += piece; });
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        path: new URL(request.url ?? '/', 'http://wire').pathname,
        headers: request.headers,
        body: raw ? JSON.parse(raw) as unknown : undefined,
      });
      let isClosed = false;
      response.once('close', () => {
        isClosed = !response.writableFinished;
        if (isClosed) for (const resolve of disconnectWaiters.splice(0)) resolve();
      });
      const answer = answers.shift() ?? { status: 500 };
      void send(response, answer, () => isClosed);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    answer: (answer) => { answers.push(answer); },
    disconnected: () => new Promise<void>((resolve) => { disconnectWaiters.push(resolve); }),
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
