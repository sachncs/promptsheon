import { isAxiosError, type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';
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

/** Lowest status of an error response; anything below it is the download itself. */
const FIRST_ERROR_STATUS = 400;

/**
 * `transformResponse` of a request that downloads bytes: a successful body
 * stays exactly the bytes the server sent, and an error body is parsed as
 * JSON. Without it a refusal arrives as bytes too, so a 503 `DATABASE_BUSY`
 * would not be recognised and retried by {@link retryWhenDatabaseBusy}, and its
 * error envelope would not reach the caller. An error body that is not JSON
 * is left as it came.
 */
export function decodeDownloadErrorBody(data: unknown, _headers?: unknown, status?: number): unknown {
  if (status === undefined || status < FIRST_ERROR_STATUS) return data;
  let bytes: Uint8Array;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else return data;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return data;
  }
}

/**
 * Request options of a download whose body must be kept byte for byte, such
 * as a signed export: the body arrives as an `ArrayBuffer`, and an error body
 * is decoded by {@link decodeDownloadErrorBody}, so the download is retried on
 * a busy database like any other GET.
 */
export const arrayBufferDownload: Pick<AxiosRequestConfig, 'responseType' | 'transformResponse'> = {
  responseType: 'arraybuffer',
  transformResponse: decodeDownloadErrorBody,
};
