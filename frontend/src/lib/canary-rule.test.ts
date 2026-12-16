// Proves the release page's canary rule form sends what `PUT /api/releases/:id/canary-rule` accepts.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canaryRuleFormOf, readCanaryRuleForm } from './canary-rule.ts';

describe('readCanaryRuleForm', () => {
  it('reads a full rule, trimming each field', () => {
    assert.deepEqual(readCanaryRuleForm({ percent: ' 25 ', windowSeconds: '3600', segmentExpr: ' header.x-segment-cohort == "beta" ' }), {
      ok: true,
      rule: { percent: 25, windowSeconds: 3600, segmentExpr: 'header.x-segment-cohort == "beta"' },
    });
  });

  it('sends a blank window and segment as null, which clears them', () => {
    assert.deepEqual(readCanaryRuleForm({ percent: '0', windowSeconds: '', segmentExpr: '  ' }), {
      ok: true,
      rule: { percent: 0, windowSeconds: null, segmentExpr: null },
    });
  });

  it('names every wrong field at once', () => {
    const result = readCanaryRuleForm({ percent: '101', windowSeconds: '0', segmentExpr: 'tenant == "a"' });
    assert.equal(result.ok, false);
    assert.deepEqual(!result.ok && result.errors, {
      percent: 'Enter a whole number from 0 to 100.',
      windowSeconds: 'Enter whole seconds from 1 to 2592000 (30 days), or leave it blank to judge on the newest evaluation.',
      segmentExpr: "Invalid segment: unknown attribute 'tenant'; use organization, user, environment or header.x-segment-... (at character 1).",
    });
  });

  it('refuses fractions, signs and words in the numbers', () => {
    for (const percent of ['12.5', '-1', 'ten', '']) {
      assert.equal(readCanaryRuleForm({ percent, windowSeconds: '', segmentExpr: '' }).ok, false, percent);
    }
    for (const windowSeconds of ['1.5', '-60', '2592001', '1e3']) {
      assert.equal(readCanaryRuleForm({ percent: '10', windowSeconds, segmentExpr: '' }).ok, false, windowSeconds);
    }
  });
});

describe('canaryRuleFormOf', () => {
  it('fills the form from a stored rule, blank where none is set', () => {
    assert.deepEqual(canaryRuleFormOf({ canaryPercent: 10, canaryWindowSeconds: 600, canarySegmentExpr: 'user == "a"' }), {
      percent: '10', windowSeconds: '600', segmentExpr: 'user == "a"',
    });
    assert.deepEqual(canaryRuleFormOf({ canaryPercent: 10 }), { percent: '10', windowSeconds: '', segmentExpr: '' });
  });
});
