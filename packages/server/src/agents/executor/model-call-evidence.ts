import { AfterModelCallEvent, BeforeModelCallEvent, type Agent } from '@strands-agents/sdk';
import { computeCostUsd, type TokenUsage } from '../../llm/pricing.js';
import { hashTelemetry } from '../../observability/redaction.js';

/** Dependencies of {@link attachModelCallEvidence}. */
export interface ModelCallEvidenceOptions {
  provider: string;
  modelId: string;
  /** Token usage accumulated by the agent so far. */
  usage(): TokenUsage | undefined;
  /** Receives the payload of one `model.called` evidence entry. */
  record(payload: Record<string, unknown>): void;
}

/**
 * Records one `model.called` evidence entry per model call of a tool loop,
 * matching the entry the provider-adapter path writes for its single call.
 *
 * Per-call usage is the growth of the agent's accumulated usage across the
 * call. Calls that failed or were cancelled by an earlier hook (such as the
 * spend guard, which must be attached first) never reached the provider and
 * produce no entry.
 */
export function attachModelCallEvidence(agent: Agent, options: ModelCallEvidenceOptions): void {
  let startedAt = 0;
  let usageBefore: TokenUsage | undefined;
  let skipped = false;
  agent.addHook(BeforeModelCallEvent, (event) => {
    startedAt = Date.now();
    usageBefore = options.usage();
    skipped = Boolean(event.cancel);
  });
  agent.addHook(AfterModelCallEvent, (event) => {
    if (skipped || event.error || !event.stopData) return;
    const after = options.usage();
    const delta: TokenUsage = {
      inputTokens: (after?.inputTokens ?? 0) - (usageBefore?.inputTokens ?? 0),
      outputTokens: (after?.outputTokens ?? 0) - (usageBefore?.outputTokens ?? 0),
      cacheReadInputTokens: (after?.cacheReadInputTokens ?? 0) - (usageBefore?.cacheReadInputTokens ?? 0),
      cacheWriteInputTokens: (after?.cacheWriteInputTokens ?? 0) - (usageBefore?.cacheWriteInputTokens ?? 0),
    };
    const text = event.stopData.message.content
      .flatMap((block) => (block.type === 'textBlock' ? [block.text] : []))
      .join('');
    options.record({
      provider: options.provider,
      model: options.modelId,
      outputLength: text.length,
      outputHash: hashTelemetry(text),
      promptTokens: delta.inputTokens + (delta.cacheReadInputTokens ?? 0) + (delta.cacheWriteInputTokens ?? 0),
      completionTokens: delta.outputTokens,
      costUsd: computeCostUsd(options.modelId, delta) ?? 0,
      latencyMs: Date.now() - startedAt,
      stopReason: event.stopData.stopReason,
    });
  });
}
