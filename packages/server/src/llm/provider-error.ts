/**
 * Typed provider failures and the bounded retry policy that acts on them.
 *
 * Callers (the gateway, the circuit breaker, the durable worker) must be able
 * to tell "the provider is overloaded, try later" from "this request is
 * wrong, never retry" without parsing message strings, so every failure that
 * crosses the provider boundary is a {@link ProviderError}.
 */

/** Why a provider call failed. */
export type ProviderErrorKind =
  | 'rate_limited'
  | 'overloaded'
  | 'server_error'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'auth'
  | 'client_error'
  | 'refusal'
  | 'truncated'
  | 'unexpected_output'
  | 'protocol'
  | 'configuration'
  /** The server cannot serve this request at all (501, 505, ...): sending it again gets the same answer. */
  | 'unsupported';

/** Kinds that may succeed if the same request is sent again later. */
const RETRYABLE_KINDS: ReadonlySet<ProviderErrorKind> = new Set<ProviderErrorKind>([
  'rate_limited',
  'overloaded',
  'server_error',
  'network',
  'timeout',
]);

/** Fields needed to build a {@link ProviderError}. */
export interface ProviderErrorInit {
  provider: string;
  kind: ProviderErrorKind;
  message: string;
  /** HTTP status of the upstream response, when there was one. */
  statusCode?: number;
  /** Delay the provider asked for via `retry-after`, in milliseconds. */
  retryAfterMs?: number;
  /** What the provider charged for a response this error rejects; see {@link ProviderError.billed}. */
  billed?: BilledUsage;
  cause?: unknown;
}

/** Usage and priced cost of a provider response that was billed even though the call failed. */
export interface BilledUsage {
  costUsd: number;
  promptTokens: number;
  completionTokens: number;
}

/**
 * A failure of one provider call. `statusCode` is the upstream HTTP status so
 * route-level mapping (`statusCodeOf`) keeps working; `retryable` is derived
 * from `kind` so it cannot disagree with it.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly kind: ProviderErrorKind;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  /** True only for transient failures: 429, 529, a 5xx other than an `unsupported` one, timeouts and network errors. */
  readonly retryable: boolean;
  /**
   * Set when the provider answered and charged for it but the answer was
   * rejected (a refusal, a truncation, a cancellation after the response).
   * Spend accounting must book it: the money is gone either way.
   */
  readonly billed?: BilledUsage;

  constructor(init: ProviderErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'ProviderError';
    this.provider = init.provider;
    this.kind = init.kind;
    if (init.statusCode !== undefined) this.statusCode = init.statusCode;
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
    if (init.billed !== undefined) this.billed = init.billed;
    this.retryable = RETRYABLE_KINDS.has(init.kind);
  }
}

/**
 * 5xx statuses that say the server cannot serve the request rather than that
 * it failed this time: 501 Not Implemented (also how the record/replay server
 * refuses a request it has no recording of), 505 HTTP Version Not Supported,
 * 506 Variant Also Negotiates, 508 Loop Detected, 510 Not Extended and
 * 511 Network Authentication Required.
 */
const UNSUPPORTED_STATUSES: ReadonlySet<number> = new Set([501, 505, 506, 508, 510, 511]);

/** Maps an upstream HTTP status to a failure kind. */
export function classifyHttpStatus(status: number): ProviderErrorKind {
  if (status === 429) return 'rate_limited';
  if (status === 529) return 'overloaded';
  if (status === 408) return 'timeout';
  if (status === 401 || status === 403) return 'auth';
  if (UNSUPPORTED_STATUSES.has(status)) return 'unsupported';
  if (status >= 500) return 'server_error';
  return 'client_error';
}

/**
 * True when a response with this HTTP status may succeed if the same request
 * is sent again later (429, 529, 408 and every other 5xx). The one rule every
 * retry layer applies: the router, the durable worker's classification of a
 * failed run, and the vendor SDKs agent models call through.
 */
export function isTransientHttpStatus(status: number): boolean {
  return RETRYABLE_KINDS.has(classifyHttpStatus(status));
}

/**
 * Parses a `retry-after` header (delta-seconds or HTTP date) into
 * milliseconds. Returns `undefined` when absent or unparseable.
 */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * True when a failure should count against a provider's circuit breaker.
 * A client error or refusal says nothing about provider health, so it must
 * not open the circuit; unknown errors are counted conservatively.
 */
export function countsAgainstCircuit(error: unknown): boolean {
  return !(error instanceof ProviderError) || error.retryable;
}

/** Kinds that blame the request or its content, not the provider that answered it. */
const REQUEST_FAULT_KINDS: ReadonlySet<ProviderErrorKind> = new Set<ProviderErrorKind>(['client_error', 'refusal', 'unexpected_output']);

/**
 * True when another provider would fail the same way: the request was
 * rejected as malformed, or the model refused or answered with something
 * other than text. Falling back on these only repeats the spend, and for a
 * refusal it would shop the prompt around until some model complies.
 */
export function isRequestFault(error: unknown): boolean {
  return error instanceof ProviderError && REQUEST_FAULT_KINDS.has(error.kind);
}

/** Bounded retry settings. Delays are in milliseconds. */
export interface RetryPolicy {
  /** Total attempts including the first; 1 disables retrying. */
  maxAttempts: number;
  baseDelayMs: number;
  /** Cap for backoff, and the longest `retry-after` that will be waited out. */
  maxDelayMs: number;
  /** Source of jitter in [0, 1); injectable for deterministic tests. */
  random?: () => number;
  /** Abort-aware delay; injectable so tests need no real timers. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Default policy: three attempts, 0.5s base, 20s ceiling. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 20_000 };

/** Delays for `ms`, rejecting with the signal's reason if it aborts first. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function validate(policy: RetryPolicy): void {
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) throw new Error('maxAttempts must be a positive integer');
  if (!(policy.baseDelayMs >= 0) || !(policy.maxDelayMs >= 0)) throw new Error('retry delays must be non-negative');
}

/**
 * Runs `operation`, retrying only {@link ProviderError}s marked retryable.
 * Waits for the provider's `retry-after` when given (giving up instead of
 * waiting longer than `maxDelayMs`), otherwise full-jitter exponential backoff.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  policy: RetryPolicy,
  signal?: AbortSignal,
): Promise<T> {
  validate(policy);
  const sleep = policy.sleep ?? abortableSleep;
  const random = policy.random ?? Math.random;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof ProviderError) || !error.retryable || attempt >= policy.maxAttempts || signal?.aborted) throw error;
      let delayMs: number;
      if (error.retryAfterMs !== undefined) {
        if (error.retryAfterMs > policy.maxDelayMs) throw error;
        delayMs = error.retryAfterMs;
      } else {
        delayMs = Math.floor(random() * Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1)));
      }
      await sleep(delayMs, signal);
    }
  }
}
