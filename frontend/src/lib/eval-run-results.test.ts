// Proves what the eval run page says about a run's results while they load and after retention.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EvalResult } from './api.ts';
import { evalRunResultsView, scoredCasesText } from './eval-run-results.ts';

const result: EvalResult = { id: 'r1', runId: 'run-1', caseId: 'c1', seq: 1, passed: true, actual: 'ok', error: '', latencyMs: 5 };

describe('evalRunResultsView', () => {
  it('is loading, not empty, until the results query answers', () => {
    assert.deepEqual(evalRunResultsView({}, undefined), { kind: 'loading' });
  });

  it('is purged when retention deleted the results, whether or not they were read', () => {
    const purgedAt = '2026-12-01T00:00:00.000Z';
    assert.deepEqual(evalRunResultsView({ resultsPurgedAt: purgedAt }, undefined), { kind: 'purged', purgedAt });
    assert.deepEqual(evalRunResultsView({ resultsPurgedAt: purgedAt }, []), { kind: 'purged', purgedAt });
  });

  it('is sealed when the server withheld the results of a sealed dataset', () => {
    assert.deepEqual(evalRunResultsView({}, undefined, true), { kind: 'sealed' });
    assert.equal(scoredCasesText({ kind: 'sealed' }, 4), null);
  });

  it('holds the rows once read, including none', () => {
    assert.deepEqual(evalRunResultsView({}, [result]), { kind: 'loaded', rows: [result] });
    assert.deepEqual(evalRunResultsView({}, []), { kind: 'loaded', rows: [] });
  });
});

describe('scoredCasesText', () => {
  it('counts only results it has read', () => {
    assert.equal(scoredCasesText({ kind: 'loaded', rows: [result] }, 4), '1 of 4 cases scored');
    assert.equal(scoredCasesText({ kind: 'loaded', rows: [] }, 4), '0 of 4 cases scored');
  });

  it('says nothing rather than "0 of N" while results load or after they were deleted', () => {
    assert.equal(scoredCasesText({ kind: 'loading' }, 4), null);
    assert.equal(scoredCasesText({ kind: 'purged', purgedAt: '2026-12-01T00:00:00.000Z' }, 4), null);
  });
});
