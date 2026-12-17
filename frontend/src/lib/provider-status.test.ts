// Proves that the provider card says how the connection stands in words: no key, no call yet,
// or how the newest call (a recorded one or a test made on the page) went, and when.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { connectionSummaryOf, ProviderStatusSchema, providerName, timeAgo, type ConnectionTestResult, type ProviderStatus } from './provider-status.ts';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');

const connected: ProviderStatus = { provider: 'anthropic', model: 'claude-haiku-5-5', keyStored: true, customBaseUrl: null, lastCall: null };

function failedTest(at: string): ConnectionTestResult {
  return {
    outcome: 'failed', provider: 'anthropic', model: 'claude-haiku-5-5', at, latencyMs: 4, costUsd: 0, reachedProvider: true,
    message: 'Anthropic responded 501: no recorded Claude exchange', errorKind: 'unsupported',
  };
}

describe('connectionSummaryOf', () => {
  it('asks for a key when none is stored, whatever the last call did', () => {
    const summary = connectionSummaryOf({ ...connected, keyStored: false }, null, NOW);
    assert.equal(summary.label, 'No key stored');
    assert.equal(summary.kind, 'warning');
  });

  it('says no call was made yet rather than claiming a connection', () => {
    assert.equal(connectionSummaryOf(connected, null, NOW).label, 'Not called yet');
  });

  it('reports the newest recorded success with where it came from and when', () => {
    const status = { ...connected, lastCall: { outcome: 'succeeded' as const, at: '2026-12-17T11:55:00.000Z', model: 'claude-haiku-5-5', source: 'run' as const, detail: null } };
    const summary = connectionSummaryOf(status, null, NOW);
    assert.equal(summary.kind, 'active');
    assert.equal(summary.label, 'Connected');
    assert.equal(summary.detail, 'The last call succeeded (a run, 5 minutes ago).');
  });

  it('lets a newer failed test override an older success and gives its reason', () => {
    const status = { ...connected, lastCall: { outcome: 'succeeded' as const, at: '2026-12-17T10:00:00.000Z', model: 'claude-haiku-5-5', source: 'run' as const, detail: null } };
    const summary = connectionSummaryOf(status, failedTest('2026-12-17T11:59:30.000Z'), NOW);
    assert.equal(summary.kind, 'rejected');
    assert.equal(summary.label, 'Failing');
    assert.equal(summary.detail, 'The last call failed (a connection test, just now): Anthropic responded 501: no recorded Claude exchange');
  });

  it('keeps a newer recorded success over an older test', () => {
    const status = { ...connected, lastCall: { outcome: 'succeeded' as const, at: '2026-12-17T11:00:00.000Z', model: 'claude-haiku-5-5', source: 'model-call' as const, detail: null } };
    assert.equal(connectionSummaryOf(status, failedTest('2026-12-16T11:00:00.000Z'), NOW).label, 'Connected');
  });
});

describe('timeAgo', () => {
  it('counts in the largest whole unit, singular for one', () => {
    assert.equal(timeAgo('2026-12-17T11:59:59.000Z', NOW), 'just now');
    assert.equal(timeAgo('2026-12-17T11:59:00.000Z', NOW), '1 minute ago');
    assert.equal(timeAgo('2026-12-17T09:00:00.000Z', NOW), '3 hours ago');
    assert.equal(timeAgo('2026-12-15T12:00:00.000Z', NOW), '2 days ago');
  });

  it('never says a time in the future is ago by a negative amount', () => {
    assert.equal(timeAgo('2026-12-17T12:05:00.000Z', NOW), 'just now');
  });
});

describe('ProviderStatusSchema', () => {
  it('accepts what the server answers and names providers as people say them', () => {
    assert.deepEqual(ProviderStatusSchema.parse(connected), connected);
    assert.equal(providerName('bedrock'), 'AWS Bedrock');
    assert.equal(providerName(null), 'No provider');
  });
});
