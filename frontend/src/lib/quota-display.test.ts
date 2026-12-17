// Proves the quotas page states each policy's per-run cap and what in-flight runs hold as the server computes them.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { perRunCapLine, readRunCapPercent, reservedLine } from './quota-display.ts';

describe('perRunCapLine', () => {
  it('names the cap of each limited dimension, rounded down as the server rounds it', () => {
    assert.equal(perRunCapLine({ runCapPercent: 25, dailyTokens: 1_001, dailyCostMicros: 1_000_000 }), '25% per run: 250 tokens, $0.25');
    assert.equal(perRunCapLine({ runCapPercent: 25, dailyTokens: 3, dailyCostMicros: null }), '25% per run: 1 tokens');
    assert.equal(perRunCapLine({ runCapPercent: 50, dailyTokens: null, dailyCostMicros: null }), '50% per run');
  });
});

describe('reservedLine', () => {
  it('says what runs in flight hold, on the dimensions the policy limits', () => {
    assert.equal(reservedLine({ reserved: { jobs: 2, tokens: 500, costMicros: 500_000 }, dailyTokens: 1000, dailyCostMicros: 2_000_000 }), '2 runs in flight hold 500 tokens, $0.50');
    assert.equal(reservedLine({ reserved: { jobs: 1, tokens: 0, costMicros: 250_000 }, dailyTokens: null, dailyCostMicros: 1_000_000 }), '1 run in flight hold $0.25');
    assert.equal(reservedLine({ reserved: { jobs: 0, tokens: 0, costMicros: 0 }, dailyTokens: 1000, dailyCostMicros: null }), 'nothing held by runs in flight');
  });
});

describe('readRunCapPercent', () => {
  it('reads blank as the default and a whole percent from 1 to 100, and refuses anything else', () => {
    assert.equal(readRunCapPercent('  '), undefined);
    assert.equal(readRunCapPercent(' 40 '), 40);
    assert.equal(readRunCapPercent('100'), 100);
    for (const text of ['0', '101', '12.5', '-5', 'half']) assert.equal(readRunCapPercent(text), null, text);
  });
});
