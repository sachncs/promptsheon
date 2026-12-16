// Proves how the preconditions page shows each precondition's newest check and reads a typed timeout.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkSummaryOf, parseTimeoutSec } from './precondition-check.ts';

const CHECKED_AT = '2026-12-16T10:00:00.000Z';

describe('checkSummaryOf', () => {
  it('says a precondition that never ran has not run yet', () => {
    assert.deepEqual(checkSummaryOf({ lastCheck: null }), { kind: 'neutral', label: 'Not run yet', detail: '' });
  });

  it('shows a pass with how long it took', () => {
    assert.deepEqual(
      checkSummaryOf({ lastCheck: { outcome: 'passed', checkedAt: CHECKED_AT, detail: '', exitCode: 0, durationMs: 12 } }),
      { kind: 'active', label: 'Passed', detail: 'in 12 ms' },
    );
  });

  it('shows why a check refused the invocation', () => {
    const failed = checkSummaryOf({ lastCheck: { outcome: 'failed', checkedAt: CHECKED_AT, detail: 'exited with code 2', exitCode: 2, durationMs: 4 } });
    const refused = checkSummaryOf({ lastCheck: { outcome: 'refused', checkedAt: CHECKED_AT, detail: 'not allowed', exitCode: null, durationMs: null } });
    const timedOut = checkSummaryOf({ lastCheck: { outcome: 'timed_out', checkedAt: CHECKED_AT, detail: 'killed', exitCode: null, durationMs: 1000 } });

    assert.deepEqual(failed, { kind: 'rejected', label: 'Failed', detail: 'exited with code 2' });
    assert.deepEqual(refused, { kind: 'warning', label: 'Refused', detail: 'not allowed' });
    assert.equal(timedOut.label, 'Timed out');
  });
});

describe('parseTimeoutSec', () => {
  it('accepts whole seconds from 1 to 3600', () => {
    assert.equal(parseTimeoutSec(' 60 '), 60);
    assert.equal(parseTimeoutSec('1'), 1);
    assert.equal(parseTimeoutSec('3600'), 3600);
  });

  it('refuses anything else', () => {
    for (const raw of ['', '0', '3601', '1.5', '-5', 'ten', '1e3']) assert.equal(parseTimeoutSec(raw), null, raw);
  });
});
