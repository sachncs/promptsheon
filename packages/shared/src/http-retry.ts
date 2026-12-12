import { z } from 'zod';

/**
 * `error.code` of the 503 the server answers when a request's write found the
 * database locked by another connection past the busy timeout.
 */
export const DATABASE_BUSY_ERROR_CODE = 'DATABASE_BUSY';

/** Retries a client makes of one request refused as {@link DATABASE_BUSY_ERROR_CODE}, after the first attempt. */
export const DATABASE_BUSY_MAX_RETRIES = 3;

/** Wait before a retry when the refusal carries no usable `Retry-After`. */
export const DATABASE_BUSY_DEFAULT_RETRY_AFTER_MS = 1_000;

/**
 * Longest `Retry-After` a client waits out. A refusal that asks for longer is
 * reported to the caller instead: a lock that long is not a brief one.
 */
export const DATABASE_BUSY_MAX_RETRY_AFTER_MS = 10_000;

/**
 * Methods whose repetition has the effect of sending them once (RFC 9110
 * section 9.2.2), so a refused one may be sent again whatever the server kept.
 */
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

const MILLISECONDS_PER_SECOND = 1_000;

/** The status a database-busy refusal carries. */
const SERVICE_UNAVAILABLE_STATUS = 503;

/** Whole seconds, the delta-seconds form of `Retry-After`. */
const DELTA_SECONDS = /^\d+$/;

/**
 * Every HTTP date form names its weekday and month; `Date.parse` alone would
 * also read bare numbers such as `1.5` as dates.
 */
const NAMES_A_MONTH = /[a-z]{3}/i;

/** The body of a database-busy refusal; `nothingKept` is true only when the server committed nothing for the request. */
const databaseBusyBodySchema = z.object({
  error: z.object({
    code: z.literal(DATABASE_BUSY_ERROR_CODE),
    nothingKept: z.boolean().optional(),
  }),
});

/** A response a client received, as {@link databaseBusyRetryDelayMs} reads it. */
export interface BusyRefusal {
  /** The request's HTTP method, in any case. */
  method: string;
  /** The response status. */
  status: number;
  /** The response body, parsed from JSON; anything else is not a database-busy refusal. */
  body: unknown;
  /** The response's `Retry-After` header, if any. */
  retryAfter: string | null | undefined;
  /**
   * Set when the caller knows the request is idempotent although its method is
   * not, such as a POST that carries an idempotency key the server honours.
   */
  idempotent?: boolean;
}

/**
 * Milliseconds a `Retry-After` value asks the client to wait: whole seconds or
 * an HTTP date (a date already past is 0). Undefined when the header is absent
 * or unreadable.
 */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number): number | undefined {
  if (header === null || header === undefined) return undefined;
  const value = header.trim();
  if (DELTA_SECONDS.test(value)) return Number.parseInt(value, 10) * MILLISECONDS_PER_SECOND;
  const date = NAMES_A_MONTH.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

/**
 * How long to wait before sending a refused request again, or null when it
 * must not be sent again and the refusal should reach the caller.
 *
 * Only a 503 whose body has `error.code` {@link DATABASE_BUSY_ERROR_CODE} is
 * retried, at most {@link DATABASE_BUSY_MAX_RETRIES} times, and only when
 * sending it again cannot do anything twice: the method is idempotent, the
 * caller marked the request idempotent, or the server said it kept nothing
 * (`error.nothingKept: true`). The wait is the response's `Retry-After`, or
 * {@link DATABASE_BUSY_DEFAULT_RETRY_AFTER_MS} without one; a `Retry-After`
 * past {@link DATABASE_BUSY_MAX_RETRY_AFTER_MS} is not waited out.
 *
 * @param refusal the response the request received
 * @param retriesSoFar how many times this request has already been sent again
 * @param nowMs the current time, for a `Retry-After` given as a date
 */
export function databaseBusyRetryDelayMs(refusal: BusyRefusal, retriesSoFar: number, nowMs: number = Date.now()): number | null {
  if (refusal.status !== SERVICE_UNAVAILABLE_STATUS || retriesSoFar >= DATABASE_BUSY_MAX_RETRIES) return null;
  const body = databaseBusyBodySchema.safeParse(refusal.body);
  if (!body.success) return null;
  const repeatable = IDEMPOTENT_METHODS.has(refusal.method.toUpperCase()) || refusal.idempotent === true || body.data.error.nothingKept === true;
  if (!repeatable) return null;
  const delayMs = parseRetryAfterMs(refusal.retryAfter, nowMs) ?? DATABASE_BUSY_DEFAULT_RETRY_AFTER_MS;
  return delayMs > DATABASE_BUSY_MAX_RETRY_AFTER_MS ? null : delayMs;
}

/**
 * Resolves after `delayMs`, or rejects with the signal's reason as soon as
 * `signal` aborts, so a cancelled request does not wait out a retry.
 */
export function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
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
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
