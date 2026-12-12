import type { AppConfig } from '@promptsheon/shared';
import { Model, type BaseModelConfig, type Message, type ModelInfo, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk';
import { admitModelCall, promptUsageOfStrands, type CallScope, type PromptTokenUsage, type SpendGate } from '../hardening/cost-caps.js';
import { computeCostUsd } from '../llm/pricing.js';
import { DEFAULT_MAX_TOKENS } from '../llm/router.js';
import { cacheConversation, createModel } from './model.js';

/** How a {@link SpendGatedModel} admits and books its calls. */
export interface ModelSpendPolicy {
  /** Shared spend gate; without one every call is refused. */
  gate: SpendGate | undefined;
  /** Organization and capability each call is billed to. */
  scope: CallScope;
  /** Told what each call cost once it is booked, so a caller can total one operation's spend. Must not throw. */
  onSpent?: (costUsd: number) => void;
}

/**
 * A Strands model whose every call is admitted by the spend gate before it
 * reaches the provider and booked with the cost of the usage it reports.
 *
 * Wrapping the model rather than an agent covers every agent built from it,
 * including agents created where hooks cannot be attached (the LLM judge).
 * A refused call throws `CostCapExceededError` out of the agent invocation.
 * A call that fails before reporting usage is booked as free, as the
 * executor books it; one its cancel signal cut off is booked at its
 * reservation, as an estimate, since the provider may bill the work it did
 * (the executor books its own cut-off calls the same way).
 */
export class SpendGatedModel extends Model<BaseModelConfig> {
  constructor(private readonly inner: Model<BaseModelConfig>, private readonly policy: ModelSpendPolicy) {
    super();
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.inner.updateConfig(modelConfig);
  }

  getConfig(): BaseModelConfig {
    return this.inner.getConfig();
  }

  /** The wrapped provider's own model facts, which may override the shared ones. */
  override get modelInfo(): ModelInfo {
    return this.inner.modelInfo;
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    const config = this.inner.getConfig();
    const modelId = config.modelId ?? '';
    const hold = admitModelCall(this.policy.gate, this.policy.scope, {
      modelId,
      // The whole request is what the provider bills as input: history, system prompt and tool schemas.
      promptChars: JSON.stringify([messages, options?.systemPrompt ?? null, options?.toolSpecs ?? []]).length,
      maxOutputTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    });
    let spentUsd = 0;
    let prompt: PromptTokenUsage | undefined;
    let finished = false;
    try {
      for await (const event of this.inner.stream(messages, options)) {
        if (event.type === 'modelMetadataEvent' && event.usage) {
          prompt = promptUsageOfStrands(event.usage);
          spentUsd = computeCostUsd(modelId, {
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            cacheReadInputTokens: event.usage.cacheReadInputTokens ?? 0,
            cacheWriteInputTokens: event.usage.cacheWriteInputTokens ?? 0,
          }) ?? 0;
        }
        yield event;
      }
      finished = true;
    } finally {
      const cutOff = !finished && prompt === undefined && options?.cancelSignal?.aborted === true;
      const estimatedUsd = cutOff ? hold.heldUsd() : 0;
      spentUsd += estimatedUsd;
      hold.settle(spentUsd, prompt, estimatedUsd);
      this.policy.onSpent?.(spentUsd);
    }
  }
}

/**
 * A Strands model whose calls stop when `signal` aborts, whoever built the
 * agent that makes them. The signal is passed down as the call's
 * `cancelSignal`, so a provider model that honours it closes its request;
 * the call also rejects with the signal's reason at once, so a model that
 * does not still frees its caller. A call made after the signal aborted is
 * refused before it reaches the provider.
 *
 * Judges and other agents are built deep inside scorers that know nothing of
 * the run they serve; binding the run's signal to the model they are given
 * is what lets a cancelled run abort a judge call already in flight.
 */
export class SignalBoundModel extends Model<BaseModelConfig> {
  constructor(private readonly inner: Model<BaseModelConfig>, private readonly signal: AbortSignal) {
    super();
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.inner.updateConfig(modelConfig);
  }

  getConfig(): BaseModelConfig {
    return this.inner.getConfig();
  }

  /** The wrapped provider's own model facts, which may override the shared ones. */
  override get modelInfo(): ModelInfo {
    return this.inner.modelInfo;
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    const { signal } = this;
    signal.throwIfAborted();
    const cancelSignal = options?.cancelSignal ? AbortSignal.any([options.cancelSignal, signal]) : signal;
    const events = this.inner.stream(messages, { ...options, cancelSignal })[Symbol.asyncIterator]();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    // Never left unhandled: the race below observes it, and after the call it may still settle.
    aborted.catch(() => undefined);
    let finished = false;
    try {
      for (;;) {
        const next = await Promise.race([events.next(), aborted]);
        if (next.done) {
          finished = true;
          return;
        }
        yield next.value;
      }
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      // A call cut short still closes the provider's stream, which settles its spend; its rejection is the abort already reported.
      if (!finished) void Promise.resolve(events.return?.()).catch(() => undefined);
    }
  }
}

/** Inputs of {@link meteredModelFactory}. */
export interface MeteredModelFactoryOptions {
  config: AppConfig;
  /** Model factory injected by the caller; the configured provider's model is built when absent. */
  injected: (() => Model<BaseModelConfig>) | undefined;
  /** Shared spend gate. */
  spend: SpendGate | undefined;
  /** Organization and capability the models' calls are billed to. */
  scope: CallScope;
  /** Whether the agent calls the model several times per invocation, so its conversation is worth caching. */
  multiTurn?: boolean;
  /** Output budget of each call of the configured provider's model; the router default when absent. */
  maxTokens?: number;
  /** A model of the configured provider other than its default, as an evaluation suite names its judge. */
  modelId?: string;
  /** Told what each gated call cost; see {@link ModelSpendPolicy.onSpent}. */
  onSpent?: (costUsd: number) => void;
  /**
   * Stops every call of the models built, including one in flight, when it
   * aborts: the operation the models serve was cancelled. See {@link SignalBoundModel}.
   */
  signal?: AbortSignal;
}

/**
 * Builds the model factory an agent should use for one billed operation.
 *
 * Models of the configured provider are always gated, so without a spend gate
 * they refuse billable calls (fail closed). A caller-injected factory is
 * gated when a spend gate is given; without one it is trusted to account for
 * its own spend, which is how tests supply models over recorded exchanges.
 */
export function meteredModelFactory(options: MeteredModelFactoryOptions): () => Model<BaseModelConfig> {
  const { config, injected, spend, scope, multiTurn = false, maxTokens, modelId, onSpent, signal } = options;
  const override = maxTokens === undefined && modelId === undefined
    ? undefined
    : { provider: config.llm.defaultProvider, modelId: modelId ?? config.llm.defaultModel, ...(maxTokens === undefined ? {} : { maxTokens }) };
  const build = (): Model<BaseModelConfig> => {
    const model = injected ? injected() : createModel(config, override);
    if (multiTurn) cacheConversation(model);
    return model;
  };
  const gated = injected !== undefined && spend === undefined
    ? build
    : () => new SpendGatedModel(build(), { gate: spend, scope, ...(onSpent ? { onSpent } : {}) });
  // Bound outside the gate, so a refused or aborted call never holds a reservation.
  return signal ? () => new SignalBoundModel(gated(), signal) : gated;
}

/**
 * Model factory for an agent that was given neither a model nor a spend gate.
 *
 * Its models refuse every billable call (fail closed), so an agent that was
 * never told whom to bill cannot reach a provider.
 */
export function unbilledModelFactory(config: AppConfig): () => Model<BaseModelConfig> {
  return meteredModelFactory({ config, injected: undefined, spend: undefined, scope: { orgId: undefined, capabilityId: 'unbilled' } });
}
