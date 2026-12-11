import { MaxTokensError, type Agent, type AgentResult, type InvokeArgs, type InvokeOptions, type StopReason } from '@strands-agents/sdk';

/**
 * Stop reasons where the model declined to answer: its own refusal, the
 * provider's content filter, or a provider guardrail.
 */
const REFUSAL_STOP_REASONS: ReadonlySet<StopReason> = new Set(['refusal', 'contentFiltered', 'guardrailIntervened']);

/** Stop reasons where the answer was cut off before the model finished it. */
const TRUNCATION_STOP_REASONS: ReadonlySet<StopReason> = new Set(['maxTokens', 'modelContextWindowExceeded']);

/** The model declined to answer; its text is not an answer and must not be used as one. */
export class ModelRefusedError extends Error {
  constructor(readonly role: string, readonly stopReason: StopReason) {
    super(`${role}: the model declined to answer (${stopReason})`);
    this.name = 'ModelRefusedError';
  }
}

/** The model's answer was cut off before it finished; it is incomplete. */
export class ModelTruncatedError extends Error {
  constructor(readonly role: string, readonly stopReason: StopReason, options?: ErrorOptions) {
    super(`${role}: the answer was cut off before the model finished (${stopReason})`, options);
    this.name = 'ModelTruncatedError';
  }
}

/** True when the model was reached and answered, but the answer cannot be used (refused or cut off). */
export function isUnusableAnswer(error: unknown): boolean {
  return error instanceof ModelRefusedError || error instanceof ModelTruncatedError;
}

/** Options for {@link invokeAgent}: what the call is for, plus the agent's own invoke options. */
export type ModelCallOptions = InvokeOptions & {
  /** What the call is for (planner stage, judge, reviser, ...); named in every error. */
  role: string;
};

/**
 * The one way the server invokes a Strands agent. Strands ends a refused or
 * truncated call with a normal-looking result; this turns those into
 * {@link ModelRefusedError} and {@link ModelTruncatedError}, so no caller can
 * treat a refusal or a partial answer as output. Every other result,
 * including the limit stops the caller set (turns, tokens), is returned for
 * the caller to judge, and every other error propagates unchanged.
 */
export async function invokeAgent(agent: Agent, prompt: InvokeArgs, options: ModelCallOptions): Promise<AgentResult> {
  const { role, ...invokeOptions } = options;
  let result: AgentResult;
  try {
    result = await agent.invoke(prompt, invokeOptions);
  } catch (error) {
    if (error instanceof MaxTokensError) throw new ModelTruncatedError(role, 'maxTokens', { cause: error });
    throw error;
  }
  if (REFUSAL_STOP_REASONS.has(result.stopReason)) throw new ModelRefusedError(role, result.stopReason);
  if (TRUNCATION_STOP_REASONS.has(result.stopReason)) throw new ModelTruncatedError(role, result.stopReason);
  return result;
}
