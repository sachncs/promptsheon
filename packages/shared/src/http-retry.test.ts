import { describe, expect, it } from 'vitest';
import {
  DATABASE_BUSY_DEFAULT_RETRY_AFTER_MS,
  DATABASE_BUSY_MAX_RETRIES,
  databaseBusyRetryDelayMs,
  parseRetryAfterMs,
  waitForRetry,
  type BusyRefusal,
} from './http-retry.js';

const NOW = Date.parse('2026-12-13T00:00:00.000Z');

function busy(method: string, overrides: Partial<BusyRefusal> = {}, nothingKept?: boolean): BusyRefusal {
  return {
    method,
    status: 503,
    body: { error: { code: 'DATABASE_BUSY', message: 'the database is busy; retry the request shortly', ...(nothingKept === undefined ? {} : { nothingKept }) } },
    retryAfter: '1',
    ...overrides,
  };
}

describe('databaseBusyRetryDelayMs', () => {
  it('retries safe and idempotent methods after the Retry-After the server asked for', () => {
    for (const method of ['GET', 'get', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
      expect(databaseBusyRetryDelayMs(busy(method, { retryAfter: '2' }), 0, NOW)).toBe(2_000);
    }
  });

  it('retries POST and PATCH only when the server kept nothing or the caller marked the request idempotent', () => {
    for (const method of ['POST', 'PATCH']) {
      expect(databaseBusyRetryDelayMs(busy(method), 0, NOW)).toBeNull();
      expect(databaseBusyRetryDelayMs(busy(method, {}, false), 0, NOW)).toBeNull();
      expect(databaseBusyRetryDelayMs(busy(method, {}, true), 0, NOW)).toBe(1_000);
      expect(databaseBusyRetryDelayMs(busy(method, { idempotent: true }), 0, NOW)).toBe(1_000);
    }
  });

  it('stops after the bounded number of retries', () => {
    expect(databaseBusyRetryDelayMs(busy('GET'), DATABASE_BUSY_MAX_RETRIES - 1, NOW)).toBe(1_000);
    expect(databaseBusyRetryDelayMs(busy('GET'), DATABASE_BUSY_MAX_RETRIES, NOW)).toBeNull();
  });

  it('retries only the database-busy 503, not another 503 or another status', () => {
    expect(databaseBusyRetryDelayMs(busy('GET', { body: { error: { code: 'SERVER_STOPPING', message: 'restarting' } } }), 0, NOW)).toBeNull();
    expect(databaseBusyRetryDelayMs(busy('GET', { body: 'Service Unavailable' }), 0, NOW)).toBeNull();
    expect(databaseBusyRetryDelayMs(busy('GET', { status: 500 }), 0, NOW)).toBeNull();
  });

  it('waits a default without a usable Retry-After, and does not wait out one past the cap', () => {
    expect(databaseBusyRetryDelayMs(busy('GET', { retryAfter: undefined }), 0, NOW)).toBe(DATABASE_BUSY_DEFAULT_RETRY_AFTER_MS);
    expect(databaseBusyRetryDelayMs(busy('GET', { retryAfter: 'soon' }), 0, NOW)).toBe(DATABASE_BUSY_DEFAULT_RETRY_AFTER_MS);
    expect(databaseBusyRetryDelayMs(busy('GET', { retryAfter: '60' }), 0, NOW)).toBeNull();
  });
});

describe('parseRetryAfterMs', () => {
  it('reads whole seconds and HTTP dates', () => {
    expect(parseRetryAfterMs('3', NOW)).toBe(3_000);
    expect(parseRetryAfterMs(' 0 ', NOW)).toBe(0);
    expect(parseRetryAfterMs(new Date(NOW + 4_000).toUTCString(), NOW)).toBe(4_000);
    expect(parseRetryAfterMs(new Date(NOW - 4_000).toUTCString(), NOW)).toBe(0);
    expect(parseRetryAfterMs('1.5', NOW)).toBeUndefined();
    expect(parseRetryAfterMs(null, NOW)).toBeUndefined();
  });
});

describe('waitForRetry', () => {
  it('stops waiting as soon as the request is cancelled', async () => {
    const controller = new AbortController();
    const waiting = waitForRetry(60_000, controller.signal);
    controller.abort(new Error('cancelled by the caller'));
    await expect(waiting).rejects.toThrow('cancelled by the caller');
    await expect(waitForRetry(1, controller.signal)).rejects.toThrow('cancelled by the caller');
    await expect(waitForRetry(1)).resolves.toBeUndefined();
  });
});
