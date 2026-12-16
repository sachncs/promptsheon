import type { Dispatcher } from 'undici';
import { safeErrorMessage } from '../observability/error-message.js';
import { withDispatcher } from '../security/outbound-url.js';
import {
  ProviderError,
  classifyHttpStatus,
  parseRetryAfter,
  withRetry,
  type RetryPolicy,
} from './provider-error.js';

/** Inputs for one provider HTTP call. */
export interface ProviderHttpRequest {
  /** Provider id recorded on any resulting {@link ProviderError}. */
  provider: string;
  /** Human label used in error messages, e.g. `Anthropic`. */
  label: string;
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  /** Caller cancellation; combined with the timeout, never replacing it. */
  signal?: AbortSignal | undefined;
  /** Per-attempt timeout. */
  timeoutMs: number;
  /** Omit for a single attempt (probes). */
  retry?: RetryPolicy | undefined;
  /** Connection dispatcher, e.g. one that refuses private addresses; omit for the default. */
  dispatcher?: Dispatcher | undefined;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

async function attempt(request: ProviderHttpRequest): Promise<Response> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(request.url, withDispatcher({
      method: request.method ?? 'POST',
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      signal,
      // Provider APIs do not redirect; following one could carry the request, and its key, anywhere.
      redirect: 'error',
    }, request.dispatcher));
  } catch (cause) {
    if (request.signal?.aborted) {
      throw new ProviderError({ provider: request.provider, kind: 'aborted', message: `${request.label} request was cancelled`, cause });
    }
    if (isTimeout(cause)) {
      throw new ProviderError({ provider: request.provider, kind: 'timeout', message: `${request.label} request timed out after ${request.timeoutMs}ms`, cause });
    }
    throw new ProviderError({ provider: request.provider, kind: 'network', message: `${request.label} request failed: ${safeErrorMessage(cause)}`, cause });
  }
  if (response.ok) return response;
  const body = await response.text().catch(() => '');
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
  throw new ProviderError({
    provider: request.provider,
    kind: classifyHttpStatus(response.status),
    message: `${request.label} responded ${response.status}: ${safeErrorMessage(body)}`,
    statusCode: response.status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

/**
 * Sends one provider request and returns the successful response.
 *
 * Every failure is a {@link ProviderError}. Transient failures (429, 529,
 * 5xx, timeouts, network) are retried per `retry`; 4xx responses, and a 5xx
 * that says the server cannot serve the request (501, 505, ...), never are.
 */
export function fetchProvider(request: ProviderHttpRequest): Promise<Response> {
  return request.retry ? withRetry(() => attempt(request), request.retry, request.signal) : attempt(request);
}

/** Parses a JSON response body, mapping malformed JSON to a typed protocol error. */
export async function readProviderJson(response: Response, provider: string, label: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    throw new ProviderError({ provider, kind: 'protocol', message: `${label} returned a body that is not valid JSON`, cause });
  }
}
