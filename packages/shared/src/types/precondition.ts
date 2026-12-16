/**
 * How the newest check of a precondition ended: it passed, its program
 * exited non-zero (`failed`), ran out of time or wrote too much output and
 * was killed, could not start (`error`), or was refused without running
 * (`refused`: its program is not on the operator's allow-list, or it has no
 * program).
 */
export const PRECONDITION_OUTCOMES = ['passed', 'failed', 'timed_out', 'output_exceeded', 'error', 'refused'] as const;

/** One of {@link PRECONDITION_OUTCOMES}. */
export type PreconditionOutcome = (typeof PRECONDITION_OUTCOMES)[number];

/** The newest check of a precondition, as run before an invocation of its capability. */
export interface PreconditionCheckResult {
  outcome: PreconditionOutcome;
  checkedAt: string;
  /** Why it did not pass, in words; empty when it passed. */
  detail: string;
  /** The program's exit code, or null when it was killed, refused or never started. */
  exitCode: number | null;
  durationMs: number | null;
}

/**
 * A program that must exit 0 before any version of a capability runs. It
 * runs without a shell, as `argv`, with a minimal environment and a timeout.
 */
export interface Precondition {
  id: string;
  capabilityId: string;
  name: string;
  /**
   * The program (an absolute path) and its arguments, passed as they are.
   * Empty for a precondition whose command could not be read as an argv when
   * commands became argvs; it stays disabled until given one.
   */
  argv: string[];
  /** `argv` as one shell-quoted line, for display; the command as typed when `argv` is empty. */
  command: string;
  timeoutSec: number;
  enabled: boolean;
  createdAt: string;
  updatedAt?: string;
  /** The newest check, or null when it never ran. */
  lastCheck: PreconditionCheckResult | null;
}
