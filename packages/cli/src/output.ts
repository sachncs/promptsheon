import { databaseBusyRetryDelayMs, waitForRetry } from '@promptsheon/shared/http-retry';
import { CliError, NetworkError, ApiError, AuthError } from './errors.js';

/** Output format (`text` or `json`) and whether the command is a dry run. */
export interface OutputMode {
  /** 'text' prints human-friendly lines; 'json' prints the raw payload. */
  format: 'text' | 'json';
  /** When set, mutating commands print the would-be request and exit 0 without firing it. */
  dryRun: boolean;
}

/** Splits `argv` into positional arguments and the output flags. */
export function parseFlags(argv: string[]): { positional: string[]; flags: OutputMode } {
  const positional: string[] = [];
  let format: 'text' | 'json' = 'text';
  let dryRun = false;
  for (const a of argv) {
    if (a === '--json') format = 'json';
    else if (a === '--dry-run') dryRun = true;
    else if (!a.startsWith('--')) positional.push(a);
  }
  return { positional, flags: { format, dryRun } };
}

/** How {@link ApiClient.post} sends a request. */
export interface PostOptions {
  /** Print the would-be request instead of sending it. */
  dryRun?: boolean;
  /** The server answers a repeat with the first request's result, such as a POST with an idempotency key. */
  idempotent?: boolean;
}

/** Minimal HTTP client the commands depend on, so tests can substitute one. */
export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown, opts?: PostOptions): Promise<T>;
}

/** A response body exactly as the server sent it, with its headers. */
export interface RawResponse {
  body: Buffer;
  headers: Headers;
}

/**
 * Client for commands that must keep a response byte for byte, such as a
 * signed export whose detached signature covers the exact body.
 */
export interface RawApiClient {
  getRaw(path: string): Promise<RawResponse>;
}

/**
 * Builds an {@link ApiClient} from `PROMPTSHEON_API_URL` and `PROMPTSHEON_API_KEY`.
 *
 * A request the server refuses with 503 `DATABASE_BUSY`, because another process briefly held the
 * database lock, is sent again after the server's `Retry-After`, a bounded number of times, when
 * sending it again cannot do anything twice: a GET, a POST marked idempotent, or any request the
 * server says it kept nothing of. See `databaseBusyRetryDelayMs` in `@promptsheon/shared/http-retry`.
 */
export function makeClient(): ApiClient & RawApiClient {
  const base = process.env['PROMPTSHEON_API_URL'] ?? 'http://127.0.0.1:8080';
  const key = process.env['PROMPTSHEON_API_KEY'] ?? '';

  function parseBody(text: string): unknown {
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return text;
    }
  }

  /** The CLI error for a failure status and its body. */
  function failure(res: Response, text: string): CliError {
    if (res.status === 401 || res.status === 403) return new AuthError(`${res.status}: ${text}`);
    if (res.status === 404) return new ApiError(404, `not found`, parseBody(text));
    return new ApiError(res.status, text || res.statusText, parseBody(text));
  }

  /** Sends one request, again while the database is briefly busy, and maps a failure status to its CLI error. */
  async function send(method: string, path: string, init: RequestInit, idempotent = false): Promise<Response> {
    for (let retries = 0; ; retries++) {
      let res: Response;
      try {
        res = await fetch(`${base}/api${path}`, init);
      } catch (err) {
        const reason = (err as Error).message ?? 'network error';
        throw new NetworkError(`${method.toUpperCase()} ${path}: ${reason}`);
      }
      if (res.ok) return res;
      const text = await res.text().catch(() => '');
      const delayMs = databaseBusyRetryDelayMs({
        method,
        status: res.status,
        body: parseBody(text),
        retryAfter: res.headers.get('retry-after'),
        idempotent,
      }, retries);
      if (delayMs === null) throw failure(res, text);
      await waitForRetry(delayMs);
    }
  }

  async function call<T>(
    method: string,
    path: string,
    body: unknown,
    { dryRun = false, idempotent = false }: PostOptions,
  ): Promise<T> {
    const init: RequestInit = {
      method,
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (dryRun) {
      // Surface the would-be request and return early so the caller
      // can format it for humans or pipes.
      const out = {
        dryRun: true,
        method,
        url: `${base}/api${path}`,
        body: body ?? null,
        // Dry-run output lands in terminals and CI logs; never echo the key.
        headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer [redacted]' } : {}) },
      };
      return out as unknown as T;
    }
    const res = await send(method, path, init, idempotent);
    const text = await res.text().catch(() => '');
    return parseBody(text) as T;
  }
  return {
    get: (p) => call('GET', p, undefined, {}),
    post: (p, b, opts) => call('POST', p, b, opts ?? {}),
    getRaw: async (p) => {
      const res = await send('GET', p, { method: 'GET', headers: key ? { authorization: `Bearer ${key}` } : {} });
      return { body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    },
  };
}

/** Writes a payload to stdout as text or JSON. */
export function print(format: 'text' | 'json', payload: unknown): void {
  if (format === 'json') {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (payload === undefined || payload === null) {
    console.log('(no output)');
    return;
  }
  if (typeof payload === 'string') {
    console.log(payload);
    return;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) console.log(formatLine(item));
    return;
  }
  console.log(formatLine(payload));
}

function formatLine(value: unknown): string {
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const id = obj['id'] ?? obj['slug'] ?? '';
    const name = obj['name'] ?? obj['label'] ?? obj['title'] ?? '';
    return `${id}  ${name}`.trim();
  }
  return String(value);
}

/** Prints an error in the chosen format and returns the process exit code for it. */
export function handleError(err: unknown, format: 'text' | 'json'): number {
  if (err instanceof CliError) {
    if (format === 'json') {
      console.log(JSON.stringify({ error: { code: err.code, message: err.message, detail: err.detail ?? null } }, null, 2));
    } else {
      console.error(`error: ${err.message}`);
      if (err.detail && format === 'text') {
        console.error(JSON.stringify(err.detail, null, 2));
      }
    }
    return err.code;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (format === 'json') {
    console.log(JSON.stringify({ error: { code: 'UNKNOWN', message: msg } }, null, 2));
  } else {
    console.error(`error: ${msg}`);
  }
  return 1;
}