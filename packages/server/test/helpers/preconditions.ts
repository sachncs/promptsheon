import { PreconditionFailedError, type PreconditionCheck, type PreconditionCheckRequest } from '../../src/application/precondition-gate.js';

/** The precondition {@link refusingPreconditions} refuses every check with. */
export const REFUSING_PRECONDITION = { id: 'precondition-1', name: 'db reachable' } as const;

/**
 * A precondition gate whose capability's one precondition never passes, as
 * `/usr/bin/false` would: every check is recorded in `requests` and refused
 * with the {@link PreconditionFailedError} the real gate throws.
 */
export function refusingPreconditions(): PreconditionCheck & { requests: PreconditionCheckRequest[] } {
  const requests: PreconditionCheckRequest[] = [];
  return {
    requests,
    async assertSatisfied(request) {
      requests.push(request);
      throw new PreconditionFailedError(REFUSING_PRECONDITION, {
        outcome: 'failed', checkedAt: '2026-12-17T00:00:00.000Z', detail: 'exited with code 1', exitCode: 1, durationMs: 2,
      });
    },
  };
}

/** The error envelope every gated entry point answers a refusal with. */
export const PRECONDITION_FAILED_BODY = {
  error: {
    code: 'PRECONDITION_FAILED',
    message: 'precondition "db reachable" did not pass: exited with code 1',
    precondition: { ...REFUSING_PRECONDITION, outcome: 'failed', checkedAt: '2026-12-17T00:00:00.000Z' },
  },
} as const;
