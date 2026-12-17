// Proves the release page describes a canary's live-traffic comparison as the server reports it.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { armLeftOut, armPassRate, CanaryLiveComparisonSchema, liveDecisionLabel, liveSamplingLine } from './canary-live.ts';

const arm = (scored: number, passed: number, extra: { errored?: number; unscored?: number } = {}) =>
  ({ scored, passed, errored: extra.errored ?? 0, unscored: extra.unscored ?? 0, costUsd: 0 });

describe('canary live-traffic display', () => {
  it('reads the server\'s comparison, and refuses one with an unknown decision', () => {
    const body = {
      canaryReleaseId: 'c', sampleRate: 0.05, windowSeconds: null, canary: arm(6, 0), stable: arm(20, 20), baselinePassRate: 0.95,
      sequential: { decision: 'regressed', observations: 4, logLikelihoodRatio: 3, upperBound: 2.9, lowerBound: -2.2 }, decision: 'regressed', evidence: 'live traffic: ...',
    };
    assert.equal(CanaryLiveComparisonSchema.safeParse(body).success, true);
    assert.equal(CanaryLiveComparisonSchema.safeParse({ ...body, decision: 'maybe' }).success, false);
  });

  it('labels each decision', () => {
    assert.deepEqual(liveDecisionLabel('regressed'), { label: 'Regressed on live traffic', tone: 'error' });
    assert.deepEqual(liveDecisionLabel('insufficient-baseline'), { label: 'Too few samples to compare', tone: 'neutral' });
  });

  it('states each arm\'s pass rate and what it left out', () => {
    assert.equal(armPassRate(arm(20, 18)), '18 of 20 passed (90%)');
    assert.equal(armPassRate(arm(0, 0)), 'none scored yet');
    assert.equal(armLeftOut(arm(3, 3, { unscored: 2, errored: 1 })), '2 without a reference answer, 1 the scorer could not score; not compared');
    assert.equal(armLeftOut(arm(3, 3)), null);
  });

  it('states the sample rate and window', () => {
    assert.equal(liveSamplingLine({ sampleRate: 0.05, windowSeconds: null }), '5% of live runs scored, since the canary started');
    assert.equal(liveSamplingLine({ sampleRate: 0.125, windowSeconds: 3600 }), '12.5% of live runs scored, over the last 3600s');
    assert.equal(liveSamplingLine({ sampleRate: 0, windowSeconds: 600 }), 'Live scoring is off, over the last 600s');
  });
});
