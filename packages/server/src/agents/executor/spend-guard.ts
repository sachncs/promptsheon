import { BeforeModelCallEvent, type Agent } from '@strands-agents/sdk';
import { computeCostUsd, type TokenUsage } from '../../llm/pricing.js';

/** Dependencies of {@link attachSpendGuard}. */
export interface SpendGuardOptions {
  /** Model whose price turns accumulated token usage into USD. */
  modelId: string;
  /** Estimated cost of one more model call, as used by the pre-invocation check. */
  estimateUsd: number;
  /** Per-invocation cap: the cost of the whole tool loop, including the next call, must stay within it. */
  perInvocationUsd: number;
  /** Token usage accumulated by the agent so far. */
  usage(): TokenUsage | undefined;
  /** USD currently held for the node (its reservation against the daily caps). */
  heldUsd(): number;
  /**
   * Asks for `additionalUsd` more headroom against the daily caps. Returns the
   * refusal reason, or `undefined` once the extra amount is held.
   */
  reserve(additionalUsd: number): string | undefined;
  /** Called once, with the reason, when a model call is cancelled. */
  onBlocked(reason: string): void;
}

/** Handle returned by {@link attachSpendGuard}. */
export interface SpendGuard {
  /** Why a model call was cancelled, or `undefined` while the loop stayed within budget. */
  blockedReason(): string | undefined;
}

/**
 * Cancels a tool loop's follow-up model calls once they would overspend.
 *
 * The pre-invocation check only covers the first call. Before every later
 * call this hook prices the usage accumulated so far plus one more estimated
 * call, refuses when that exceeds the per-invocation cap, and otherwise tops
 * the node's reservation up to that amount or refuses when the daily caps
 * have no room. The SDK ends a cancelled loop as a normal turn, so the caller
 * must consult {@link SpendGuard.blockedReason} after the invocation.
 */
export function attachSpendGuard(agent: Agent, options: SpendGuardOptions): SpendGuard {
  let modelCalls = 0;
  let reason: string | undefined;
  agent.addHook(BeforeModelCallEvent, (event) => {
    modelCalls += 1;
    if (reason !== undefined) {
      event.cancel = true;
      return;
    }
    if (modelCalls === 1) return;
    const usage = options.usage();
    const spentUsd = usage ? computeCostUsd(options.modelId, usage) ?? 0 : 0;
    const requiredUsd = spentUsd + options.estimateUsd;
    const refusal = requiredUsd > options.perInvocationUsd
      ? `per-invocation $${options.perInvocationUsd} exceeded after $${spentUsd.toFixed(6)} spent in the tool loop`
      : requiredUsd > options.heldUsd() ? options.reserve(requiredUsd - options.heldUsd()) : undefined;
    if (refusal === undefined) return;
    reason = refusal;
    options.onBlocked(refusal);
    event.cancel = `model call refused: ${refusal}`;
  });
  return { blockedReason: () => reason };
}
