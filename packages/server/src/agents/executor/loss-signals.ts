import { AfterModelCallEvent, BeforeModelCallEvent, MessageAddedEvent, type Agent } from '@strands-agents/sdk';

/** What {@link attachLossSignals} reports; each callback runs once per occurrence. */
export interface LossSignalHandlers {
  /**
   * The conversation manager dropped or summarised earlier messages before a
   * model call, so the model no longer sees them.
   */
  onContextReduced(signal: { droppedMessages: number; remainingMessages: number }): void;
  /** A model call was made again after an earlier attempt of the same turn failed. */
  onModelRetried(signal: { attempt: number; previousError: string }): void;
}

/**
 * Makes a node agent's two silent losses explicit: history removed by its
 * conversation manager, and model calls retried by its retry strategy.
 *
 * Dropped history is detected without depending on the manager's strategy:
 * the history only grows between model calls, so a shorter history at the
 * next call means messages were removed or folded into a summary.
 */
export function attachLossSignals(agent: Pick<Agent, 'addHook' | 'messages'>, handlers: LossSignalHandlers): void {
  let knownLength = agent.messages.length;
  agent.addHook(MessageAddedEvent, () => {
    knownLength = agent.messages.length;
  });
  agent.addHook(BeforeModelCallEvent, () => {
    const remainingMessages = agent.messages.length;
    if (remainingMessages < knownLength) handlers.onContextReduced({ droppedMessages: knownLength - remainingMessages, remainingMessages });
    knownLength = remainingMessages;
  });
  let previousError: string | undefined;
  agent.addHook(AfterModelCallEvent, (event) => {
    if (event.attemptCount > 1 && previousError !== undefined) handlers.onModelRetried({ attempt: event.attemptCount, previousError });
    previousError = event.error ? event.error.name : undefined;
  });
}
