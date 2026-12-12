import { AfterModelCallEvent, BeforeModelCallEvent, type Agent } from '@strands-agents/sdk';

/** Handle returned by {@link watchForCutOffCall}. */
export interface CutOffCallWatch {
  /** True once `signal` aborted while a model call of the agent was in flight. */
  cutOff(): boolean;
  /** Stops listening to the signal; call it once the agent's invocation is over. */
  detach(): void;
}

/**
 * Tells whether a cancel or time limit cut a tool loop's model call off.
 *
 * Strands ends a cancelled loop with a normal-looking result, so the result
 * alone does not say whether a call was in flight: a loop stopped between
 * calls, or while a tool ran, has no call outstanding, while one stopped
 * mid-call may still be billed for the work the provider did. A call the
 * hooks cancelled before it was sent is not in flight. Register this after
 * every hook that can cancel a model call, so it sees their decision.
 */
export function watchForCutOffCall(agent: Pick<Agent, 'addHook'>, signal: AbortSignal): CutOffCallWatch {
  let inFlight = false;
  let cutOff = false;
  agent.addHook(BeforeModelCallEvent, (event) => {
    inFlight = !event.cancel;
  });
  agent.addHook(AfterModelCallEvent, () => {
    inFlight = false;
  });
  const onAbort = (): void => {
    cutOff ||= inFlight;
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return {
    cutOff: () => cutOff,
    detach: () => signal.removeEventListener('abort', onAbort),
  };
}
