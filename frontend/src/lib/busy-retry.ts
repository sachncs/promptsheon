import { isAxiosError, type AxiosInstance, type AxiosResponse } from 'axios';
import { databaseBusyRetryDelayMs, waitForRetry } from '@promptsheon/shared/http-retry';

declare module 'axios' {
  interface AxiosRequestConfig {
    /** Times this request has been sent again after a database-busy refusal. */
    databaseBusyRetries?: number;
  }
}

/**
 * Sends a request the server refused with 503 `DATABASE_BUSY` again, when the
 * shared policy (`databaseBusyRetryDelayMs` in `@promptsheon/shared/http-retry`)
 * allows it: a bounded number of times, after the server's `Retry-After`, and
 * only when repeating it cannot do anything twice (a GET, PUT or DELETE, or a
 * request the server says it kept nothing of). Call it first in the client's
 * error interceptor; the repeat passes through the interceptors again.
 *
 * @returns the repeated request, or null when `error` is not to be retried.
 *   The repeat rejects with the request's abort reason when it is cancelled
 *   during the wait.
 */
export function retryWhenDatabaseBusy(client: AxiosInstance, error: unknown): Promise<AxiosResponse> | null {
  if (!isAxiosError(error) || !error.config || !error.response) return null;
  const { config, response } = error;
  const retries = config.databaseBusyRetries ?? 0;
  const retryAfter: unknown = response.headers['retry-after'];
  const delayMs = databaseBusyRetryDelayMs({
    method: config.method ?? 'get',
    status: response.status,
    body: response.data,
    retryAfter: typeof retryAfter === 'string' ? retryAfter : undefined,
  }, retries);
  if (delayMs === null) return null;
  const signal = config.signal instanceof AbortSignal ? config.signal : undefined;
  return waitForRetry(delayMs, signal).then(() => client.request({ ...config, databaseBusyRetries: retries + 1 }));
}
