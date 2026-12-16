import { describe, expect, it } from 'vitest';
import { ModelThrottledError } from '@strands-agents/sdk';
import { isTransientProviderError } from '../src/agents/executor/error-classification.js';
import { CircuitOpenError } from '../src/application/execution-resilience.js';

function withFields(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), fields);
}

describe('isTransientProviderError', () => {
  it.each([429, 529, 500, 502, 503, 504, 408])('treats HTTP status %i as transient', (status) => {
    expect(isTransientProviderError(withFields('upstream', { status }))).toBe(true);
  });

  it.each([400, 401, 403, 404, 422])('treats HTTP status %i as permanent even when the message sounds transient', (status) => {
    expect(isTransientProviderError(withFields('request timed out validating', { status }))).toBe(false);
  });

  it.each([501, 505, 511])('treats HTTP status %i as permanent: the server cannot serve this request, so a durable retry repeats the refusal', (status) => {
    expect(isTransientProviderError(withFields('service unavailable for this request', { status }))).toBe(false);
  });

  it('reads statusCode and honours an explicit retryable flag over everything else', () => {
    expect(isTransientProviderError(withFields('x', { statusCode: 503 }))).toBe(true);
    expect(isTransientProviderError(withFields('rate limit', { retryable: false }))).toBe(false);
    expect(isTransientProviderError(withFields('plain', { retryable: true }))).toBe(true);
  });

  it('recognises throttling, open circuits, network codes and timeouts', () => {
    expect(isTransientProviderError(new ModelThrottledError('slow down'))).toBe(true);
    expect(isTransientProviderError(new CircuitOpenError('provider:x'))).toBe(true);
    expect(isTransientProviderError(withFields('reset', { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientProviderError(Object.assign(new Error('aborted by timeout'), { name: 'TimeoutError' }))).toBe(true);
    expect(isTransientProviderError(new Error('Overloaded, try again'))).toBe(true);
  });

  it('inspects the cause chain', () => {
    expect(isTransientProviderError(new Error('model call failed', { cause: withFields('upstream', { status: 529 }) }))).toBe(true);
  });

  it('is conservative about ordinary failures and non-errors', () => {
    expect(isTransientProviderError(new Error('invalid prompt'))).toBe(false);
    expect(isTransientProviderError('429')).toBe(false);
    expect(isTransientProviderError(undefined)).toBe(false);
  });
});
