/** Durable execution lifecycle states. */
export type ExecutionState =
  | 'queued'
  | 'running'
  /** Stopped by a watchdog for a person to resume or cancel; keeps its checkpoints. */
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed-out'
  | 'partially-completed';

const transitions: Readonly<Record<ExecutionState, readonly ExecutionState[]>> = {
  queued: ['running', 'cancelled'],
  running: ['queued', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed'],
  paused: ['queued', 'cancelled'],
  'partially-completed': ['queued', 'running', 'completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
  'timed-out': [],
};

/** Return whether a lifecycle transition is legal. */
export function canTransitionExecution(from: ExecutionState, to: ExecutionState): boolean {
  return transitions[from].includes(to);
}

/** Assert a lifecycle transition without mutating state. */
export function assertExecutionTransition(from: ExecutionState, to: ExecutionState): void {
  if (!canTransitionExecution(from, to)) {
    throw new Error(`invalid execution transition: ${from} -> ${to}`);
  }
}

/** Return whether a state is final: no transition leaves it. */
export function isTerminalExecutionState(state: ExecutionState): boolean {
  return transitions[state].length === 0;
}
