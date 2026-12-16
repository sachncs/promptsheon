// Proves runs are named by what they ran and span costs can be told apart.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatSpanCost, spanCostShare, spanCosts, traceRunTitle } from './trace-run.ts';

describe('traceRunTitle', () => {
  it('names a run by its capability version, and marks a replay', () => {
    const capability = { id: 'c', name: 'City namer', version: 2 };
    assert.equal(traceRunTitle({ name: 'manifest:abc123abc123', capability }), 'City namer v2');
    assert.equal(traceRunTitle({ name: 'replay:abc123abc123', capability }), 'City namer v2 · replay');
  });

  it("keeps the server's name for a run tied to no capability", () => {
    assert.equal(traceRunTitle({ name: 'execution:job-1', capability: null }), 'execution:job-1');
    assert.equal(traceRunTitle({ name: 'manifest:abc' }), 'manifest:abc');
  });
});

describe('formatSpanCost', () => {
  it('keeps three significant digits, so close costs read differently', () => {
    assert.equal(formatSpanCost(0.000215), '$0.000215');
    assert.equal(formatSpanCost(0.000243), '$0.000243');
    assert.equal(formatSpanCost(0.0123), '$0.0123');
    assert.equal(formatSpanCost(1.5), '$1.5000');
    assert.equal(formatSpanCost(0), '$0.0000');
  });
});

describe('spanCosts', () => {
  it('totals the costed spans and finds the single most expensive one', () => {
    const costs = spanCosts([
      { id: 'a', costUsd: 0.0002 },
      { id: 'b', costUsd: 0.0004 },
      { id: 'c', costUsd: null },
    ]);
    assert.ok(Math.abs(costs.total - 0.0006) < 1e-12);
    assert.equal(costs.mostExpensiveId, 'b');
  });

  it('marks none on a tie or when only one span cost anything', () => {
    assert.equal(spanCosts([{ id: 'a', costUsd: 0.1 }, { id: 'b', costUsd: 0.1 }]).mostExpensiveId, null);
    assert.equal(spanCosts([{ id: 'a', costUsd: 0.1 }, { id: 'b', costUsd: 0 }]).mostExpensiveId, null);
    assert.equal(spanCosts([]).mostExpensiveId, null);
  });
});

describe('spanCostShare', () => {
  it('reads a share in whole percent, and a tiny one as under one percent', () => {
    assert.equal(spanCostShare(0.25, 1), '25%');
    assert.equal(spanCostShare(0.001, 1), '<1%');
    assert.equal(spanCostShare(0, 1), '0%');
    assert.equal(spanCostShare(1, 0), '0%');
  });
});
