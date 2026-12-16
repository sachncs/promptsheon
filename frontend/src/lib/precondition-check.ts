/**
 * How the console shows a precondition's newest check, as the server stores it
 * each time the precondition runs before an invocation of its capability
 * (`PreconditionGate` in the server). Anything but `passed` refused that
 * invocation.
 */

import type { StatusKind } from '../components/brand/status-pill.tsx';
import type { Precondition } from './api.ts';

/** Environment variable in which the operator lists the programs a precondition may run. */
export const PRECONDITION_EXECUTABLES_VARIABLE = 'PROMPTSHEON_PRECONDITION_EXECUTABLES';

type Outcome = NonNullable<Precondition['lastCheck']>['outcome'];

const PRESENTATION: Record<Outcome, { kind: StatusKind; label: string }> = {
  passed: { kind: 'active', label: 'Passed' },
  failed: { kind: 'rejected', label: 'Failed' },
  timed_out: { kind: 'rejected', label: 'Timed out' },
  output_exceeded: { kind: 'rejected', label: 'Too much output' },
  error: { kind: 'error', label: 'Could not start' },
  refused: { kind: 'warning', label: 'Refused' },
};

/** The pill a precondition's newest check shows, and what it says beneath. */
export interface CheckSummary {
  kind: StatusKind;
  label: string;
  /** Why it did not pass, or how long it took; empty when it never ran. */
  detail: string;
}

/** The newest check of `precondition` as the page shows it; a precondition that never ran says so. */
export function checkSummaryOf(precondition: Pick<Precondition, 'lastCheck'>): CheckSummary {
  const check = precondition.lastCheck;
  if (check === null) return { kind: 'neutral', label: 'Not run yet', detail: '' };
  const { kind, label } = PRESENTATION[check.outcome];
  if (check.outcome === 'passed') return { kind, label, detail: check.durationMs === null ? '' : `in ${check.durationMs} ms` };
  return { kind, label, detail: check.detail };
}

/** Timeouts the server accepts, in seconds. */
export const TIMEOUT_RANGE_SEC = { min: 1, max: 3600 } as const;

/** The timeout typed in `raw` as whole seconds, or null when it is not one the server accepts. */
export function parseTimeoutSec(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= TIMEOUT_RANGE_SEC.min && value <= TIMEOUT_RANGE_SEC.max ? value : null;
}
