import { ModelThrottledError } from '@strands-agents/sdk';
import { CircuitOpenError } from '../../application/execution-resilience.js';

/** HTTP statuses that mean "try again later" rather than "your request is wrong". */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 425, 429, 529]);

/** Node and undici network error codes that indicate a recoverable connection problem. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

const TRANSIENT_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'APIConnectionError', 'APIConnectionTimeoutError']);

/** Last-resort wording match; deliberately narrow so ordinary failures are never retried. */
const TRANSIENT_MESSAGE = /\b(rate[ -]?limit(ed)?|too many requests|overloaded|service unavailable|temporarily unavailable|timed out|socket hang up)\b/i;

/** Longest cause chain inspected, so a cyclic `cause` cannot loop. */
const MAX_CAUSE_DEPTH = 4;

function numericField(error: Error, field: 'status' | 'statusCode'): number | undefined {
  const value = (error as unknown as Record<string, unknown>)[field];
  return typeof value === 'number' ? value : undefined;
}

function classifyOne(error: Error): boolean | undefined {
  const retryable = (error as unknown as Record<string, unknown>)['retryable'];
  if (typeof retryable === 'boolean') return retryable;
  if (error instanceof ModelThrottledError || error instanceof CircuitOpenError) return true;
  const status = numericField(error, 'status') ?? numericField(error, 'statusCode');
  if (status !== undefined) return status >= 500 || TRANSIENT_STATUSES.has(status);
  const code = (error as unknown as Record<string, unknown>)['code'];
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true;
  if (TRANSIENT_NAMES.has(error.name)) return true;
  return TRANSIENT_MESSAGE.test(error.message) ? true : undefined;
}

/**
 * Decides whether a model or tool failure is worth retrying later.
 *
 * An explicit `retryable` flag on the error wins; otherwise the HTTP status
 * (`status` / `statusCode`) decides, so a 4xx is never retried however its
 * message reads. Without either, known throttling, network and timeout
 * signals count as transient. Anything unrecognised is permanent: retrying a
 * deterministic failure only repeats its cost.
 */
export function isTransientProviderError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    const verdict = classifyOne(current);
    if (verdict !== undefined) return verdict;
    current = current.cause;
  }
  return false;
}
