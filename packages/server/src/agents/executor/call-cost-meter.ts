import { AfterModelCallEvent, type Agent } from '@strands-agents/sdk';
import { computeCostUsd, type TokenUsage } from '../../llm/pricing.js';

const NO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };

/** Token usage that accrued between two snapshots of an agent's accumulated usage. */
export function usageDelta(after: TokenUsage | undefined, before: TokenUsage | undefined): TokenUsage {
  const a = after ?? NO_USAGE;
  const b = before ?? NO_USAGE;
  return {
    inputTokens: a.inputTokens - b.inputTokens,
    outputTokens: a.outputTokens - b.outputTokens,
    cacheReadInputTokens: (a.cacheReadInputTokens ?? 0) - (b.cacheReadInputTokens ?? 0),
    cacheWriteInputTokens: (a.cacheWriteInputTokens ?? 0) - (b.cacheWriteInputTokens ?? 0),
  };
}

function totalTokens(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens + (usage.cacheReadInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0);
}

/** Handle returned by {@link attachCallCostMeter}. */
export interface CallCostMeter {
  /** USD spent by the tool loop so far, each model call priced on its own. */
  spentUsd(): number;
}

/**
 * Prices a tool loop one model call at a time.
 *
 * A provider's long-prompt tier applies to the prompt of a single request,
 * but an agent only reports usage summed over the whole loop. Pricing that
 * sum would bill every call at the long-prompt rate once the loop's combined
 * prompts pass the threshold, so this meter prices the usage each call added
 * as it completes. Usage reported outside a completed call (for example by a
 * call that failed part-way) is priced when {@link CallCostMeter.spentUsd} is
 * next read.
 */
export function attachCallCostMeter(
  agent: Agent,
  options: { modelId: string; usage(): TokenUsage | undefined },
): CallCostMeter {
  let accounted: TokenUsage | undefined;
  let spent = 0;
  const settle = (): void => {
    const now = options.usage();
    const delta = usageDelta(now, accounted);
    if (totalTokens(delta) <= 0) return;
    spent += computeCostUsd(options.modelId, delta) ?? 0;
    accounted = now;
  };
  agent.addHook(AfterModelCallEvent, settle);
  return {
    spentUsd: () => {
      settle();
      return spent;
    },
  };
}
