/** Signals that ask the server to stop: SIGTERM from a supervisor, SIGINT from a terminal. */
export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/** One of {@link SHUTDOWN_SIGNALS}. */
export type ShutdownSignal = (typeof SHUTDOWN_SIGNALS)[number];

/** The part of `process` that {@link handleShutdownSignals} installs its handler on. */
export interface SignalTarget {
  removeAllListeners(event: ShutdownSignal): unknown;
  on(event: ShutdownSignal, listener: () => void): unknown;
}

/**
 * Makes `onSignal` the only handler of each shutdown signal.
 *
 * Dependencies may install their own handlers: `@strands-agents/harness`
 * loads the Strands bash tool, which on import registers SIGTERM and SIGINT
 * handlers that call `process.exit(0)` at once. Left in place, they end the
 * process before the graceful shutdown drains in-flight requests, hands
 * running jobs back to the queue and flushes evidence, so a deploy would cut
 * requests and leave jobs leased until their lease expires. The bash tool's
 * cleanup is not lost: it also runs on `exit`, which the graceful shutdown
 * reaches.
 */
export function handleShutdownSignals(onSignal: (signal: ShutdownSignal) => void, target: SignalTarget = process): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    target.removeAllListeners(signal);
    target.on(signal, () => onSignal(signal));
  }
}
