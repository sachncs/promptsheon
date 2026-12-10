/**
 * A local Claude API endpoint that answers from a library of recorded
 * {@link Cassette}s, so tests and the browser suite run the real Strands
 * `AnthropicModel` and the real router against what Claude actually returned,
 * with no network access and no spend.
 *
 * - **Replay** (default): a request is identified by the SHA-256 of its
 *   canonical JSON body and answered byte for byte from its cassette. A
 *   request with no cassette fails with HTTP 501 naming the missing key, so a
 *   test can never pass on output that was not recorded, and a change to a
 *   prompt, tool or setting is caught as drift.
 * - **Record** (`PROMPTSHEON_CLAUDE_RECORD=1`, local only): a request with no
 *   cassette is sent to the real Claude API with the operator's key, admitted
 *   and booked by the spend {@link SpendLedger}, checked for credentials and
 *   written to the library. Only Haiku is recorded, and recording refuses to
 *   run in CI.
 *
 * Conditions the real API produces but that cannot be summoned on demand
 * (overload, rate limits, slow answers) are injected per request with
 * {@link ClaudeReplay.injectFault}. They are transport faults, never model
 * output.
 *
 * Standalone, for the browser suite: `node --import tsx evals/claude-replay.ts --cassettes <dir> --port <port>`.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { loadCassette, serializeCassette, type Cassette } from './cassette.js';
import { readApiKey } from './credentials.js';
import { SpendLedger } from './ledger.js';

/** Environment variable that switches a local run into record mode. */
export const RECORD_ENV = 'PROMPTSHEON_CLAUDE_RECORD';

/**
 * Environment variable naming a file that receives the path of every
 * cassette served, one per line; `prune-cassettes.ts` reads it to find
 * cassettes no test uses any more.
 */
export const USAGE_LOG_ENV = 'PROMPTSHEON_CLAUDE_USAGE_LOG';

/** The only model recorded, to keep fixture spend minimal. */
export const RECORDED_MODEL_ID = 'claude-haiku-5-5';

const UPSTREAM = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const KEY_LENGTH = 32;
const EVALS_DIR = fileURLToPath(new URL('.', import.meta.url));
const LEDGER_PATH = join(EVALS_DIR, '.ledger.json');

/** The Messages API request fields tests assert on. */
export interface MessagesRequest {
  readonly model: string;
  readonly system?: unknown;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly tools?: ReadonlyArray<{ readonly name: string }>;
  readonly tool_choice?: unknown;
  readonly max_tokens?: number;
  readonly stream?: boolean;
}

/** One request the endpoint received. */
export interface ReceivedRequest {
  readonly key: string;
  readonly body: MessagesRequest;
}

/** A transport condition applied to one request instead of, or before, its cassette. */
export interface ClaudeFault {
  /** Answer with this HTTP status and Anthropic's error body for it, e.g. 429 or 529. */
  readonly status?: number;
  /** Hold the answer this long; a client that disconnects stops the wait. */
  readonly delayMs?: number;
}

/** A running replay endpoint. */
export interface ClaudeReplay {
  /** Base URL for the Anthropic client (`clientConfig.baseURL`) or the router (`ANTHROPIC_BASE_URL`). */
  readonly url: string;
  /** Every request received, in arrival order. */
  readonly requests: ReceivedRequest[];
  /** Applies `fault` to the next request that arrives. */
  injectFault(fault: ClaudeFault): void;
  close(): Promise<void>;
}

/** Anthropic's error `type` for each status the endpoint can answer with. */
const ERROR_TYPES: Readonly<Record<number, string>> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  529: 'overloaded_error',
};

/**
 * The cassette key of a Messages API request: the SHA-256 of its JSON with
 * object keys sorted, so field order never matters. `metadata` is left out
 * because it carries per-call identifiers, not model input.
 */
export function requestKey(body: Record<string, unknown>): string {
  const { metadata: _metadata, ...input } = body;
  return createHash('sha256').update(canonicalJson(input)).digest('hex').slice(0, KEY_LENGTH);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const fields = Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${fields.map(([name, field]) => `${JSON.stringify(name)}:${canonicalJson(field)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Starts an endpoint over the cassettes in `cassetteDir`; port 0 picks a free one. */
export async function startClaudeReplay(cassetteDir: string, port = 0): Promise<ClaudeReplay> {
  const library = resolve(cassetteDir);
  const recorder = process.env[RECORD_ENV] === '1' ? createRecorder(library) : undefined;
  const requests: ReceivedRequest[] = [];
  const faults: ClaudeFault[] = [];

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = new URL(request.url ?? '/', 'http://replay').pathname;
    if (request.method !== 'POST' || path !== '/v1/messages') {
      sendError(response, 404, `the replay endpoint serves POST /v1/messages only, not ${request.method} ${path}`);
      return;
    }
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    const key = requestKey(body);
    requests.push({ key, body: body as unknown as MessagesRequest });

    const fault = faults.shift();
    if (fault?.delayMs) await holdUnlessClosed(fault.delayMs, request);
    if (request.socket.destroyed) return;
    if (fault?.status) {
      sendError(response, fault.status, `injected ${fault.status}`);
      return;
    }

    const file = join(library, `${key}.json`);
    const cassette = existsSync(file) ? loadCassette(file) : await recorder?.(key, path, body, file);
    if (!cassette) {
      sendError(response, 501, `no recorded Claude exchange ${key} (model ${String(body['model'])}) in ${library}; record it locally with ${RECORD_ENV}=1`);
      return;
    }
    const usageLog = process.env[USAGE_LOG_ENV];
    if (usageLog) appendFileSync(usageLog, `${file}\n`);
    response.writeHead(cassette.response.status, { 'content-type': cassette.response.contentType, 'request-id': `req_replay_${key}` });
    response.end(cassette.response.body);
  };

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else sendError(response, 500, error instanceof Error ? error.message : String(error));
    });
  });
  await new Promise<void>((listening) => server.listen(port, '127.0.0.1', listening));
  const { port: bound } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${bound}`,
    requests,
    injectFault: (fault) => {
      faults.push(fault);
    },
    close: () =>
      new Promise<void>((closed) => {
        server.closeAllConnections();
        server.close(() => closed());
      }),
  };
}

type Recorder = (key: string, path: string, body: Record<string, unknown>, file: string) => Promise<Cassette>;

/** Records missing cassettes from the live API, gated and booked by the spend ledger. */
function createRecorder(library: string): Recorder {
  if (process.env['CI']) throw new Error(`${RECORD_ENV} must not be set in CI: CI never calls Claude`);
  const apiKey = readApiKey();
  const ledger = new SpendLedger(LEDGER_PATH);
  mkdirSync(library, { recursive: true });
  return async (key, path, body, file) => {
    const modelId = String(body['model']);
    if (modelId !== RECORDED_MODEL_ID) throw new Error(`only ${RECORDED_MODEL_ID} is recorded, not ${modelId}`);
    const maxTokens = typeof body['max_tokens'] === 'number' ? body['max_tokens'] : 0;
    const reservation = ledger.reserve(modelId, JSON.stringify(body).length, maxTokens);
    let text: string;
    let status: number;
    let contentType: string;
    try {
      const live = await fetch(`${UPSTREAM}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
        body: JSON.stringify(body),
      });
      text = await live.text();
      status = live.status;
      contentType = live.headers.get('content-type') ?? 'application/json';
    } catch (error) {
      ledger.release(reservation);
      throw error;
    }
    ledger.settle(reservation, `replay:${key}`, modelId, usageOf(text));
    if (status !== 200) throw new Error(`Claude answered ${status} while recording ${key}: ${text.slice(0, 300)}`);
    const cassette: Cassette = {
      name: key,
      recordedAt: new Date().toISOString(),
      modelId,
      request: { method: 'POST', path, body },
      response: { status, contentType, body: text },
    };
    writeFileSync(file, serializeCassette(cassette, [apiKey]));
    return cassette;
  };
}

/** Billed usage of a JSON or server-sent-events Messages response; the last report of each field wins. */
function usageOf(text: string): { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheWriteInputTokens: number } {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
  const fields = {
    input_tokens: 'inputTokens',
    output_tokens: 'outputTokens',
    cache_read_input_tokens: 'cacheReadInputTokens',
    cache_creation_input_tokens: 'cacheWriteInputTokens',
  } as const;
  const absorb = (reported: unknown): void => {
    if (!reported || typeof reported !== 'object') return;
    for (const [wire, field] of Object.entries(fields)) {
      const amount = (reported as Record<string, unknown>)[wire];
      if (typeof amount === 'number') usage[field] = amount;
    }
  };
  const payloads = text.trimStart().startsWith('{')
    ? [text]
    : text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length));
  for (const payload of payloads) {
    try {
      const event = JSON.parse(payload) as { usage?: unknown; message?: { usage?: unknown } };
      absorb(event.message?.usage);
      absorb(event.usage);
    } catch {
      // Keep-alive and non-JSON lines carry no usage.
    }
  }
  return usage;
}

function sendError(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ type: 'error', error: { type: ERROR_TYPES[status] ?? 'api_error', message } }));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    request.on('error', fail);
  });
}

function holdUnlessClosed(ms: number, request: IncomingMessage): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    request.socket.once('close', () => {
      clearTimeout(timer);
      done();
    });
  });
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cassettes = flag('--cassettes');
  if (!cassettes) throw new Error('usage: claude-replay.ts --cassettes <dir> [--port <port>]');
  const replay = await startClaudeReplay(cassettes, Number(flag('--port') ?? 0));
  process.stdout.write(`claude replay listening on ${replay.url}\n`);
  const stop = (): void => {
    void replay.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
