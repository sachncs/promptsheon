import { BedrockModel, type Model, type BaseModelConfig } from '@strands-agents/sdk';
import type { Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';
import { AnthropicModel, type AnthropicModelOptions } from '@strands-agents/sdk/models/anthropic';
import type { CacheConfig } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import { DEFAULT_MAX_TOKENS } from '../llm/router.js';

/** Per-node override of the configured default provider and model. */
export interface ModelPolicyOverride {
  provider: string;
  modelId: string;
  /** Output budget including adaptive thinking; defaults to {@link DEFAULT_MAX_TOKENS}. */
  maxTokens?: number;
}

/** Raised when a manifest or config names a provider this server cannot build. */
export class UnsupportedProviderError extends Error {
  constructor(public readonly provider: string) {
    super(`unsupported LLM provider: ${provider}`);
    this.name = 'UnsupportedProviderError';
  }
}

/**
 * Prompt-cache layout of a single-turn call: tool definitions and the system
 * prompt are cached, because calls for the same purpose share them. The
 * conversation is not: a one-turn call never reads its own message back, so
 * caching it would only add the cache-write premium.
 */
const PREFIX_CACHE: CacheConfig = { messagesTTL: false };

/**
 * Prompt-cache layout of an agent that calls the model several times per
 * invocation (a tool loop): the conversation so far is cached too, so each
 * turn reads the previous turns from cache instead of paying for them again.
 */
const CONVERSATION_CACHE: CacheConfig = {};

/**
 * Strands' Anthropic model whose HTTP requests stop when the call is
 * cancelled. Strands 1.28 passes a stream's `cancelSignal` to the agent loop
 * but not to the Anthropic client, so a cancelled or timed-out call kept its
 * request open (and its caller waiting) until Claude finished answering. The
 * client's `fetch` here carries the signal of the call in flight.
 *
 * One instance serves one agent, whose model calls never overlap.
 */
export class CancellableAnthropicModel extends AnthropicModel {
  private readonly inFlight: { signal: AbortSignal | undefined };

  constructor(options: AnthropicModelOptions) {
    const inFlight: { signal: AbortSignal | undefined } = { signal: undefined };
    const cancellableFetch: typeof fetch = (input, init) => {
      const signals = [init?.signal, inFlight.signal].filter((signal): signal is AbortSignal => signal instanceof AbortSignal);
      return fetch(input, signals.length > 0 ? { ...init, signal: AbortSignal.any(signals) } : init);
    };
    super({ cacheConfig: PREFIX_CACHE, ...options, clientConfig: { ...options.clientConfig, fetch: cancellableFetch } });
    this.inFlight = inFlight;
  }

  override async *stream(messages: Message[], options?: StreamOptions): AsyncGenerator<ModelStreamEvent> {
    this.inFlight.signal = options?.cancelSignal;
    try {
      yield* super.stream(messages, options);
    } finally {
      this.inFlight.signal = undefined;
    }
  }
}

/**
 * Caches the conversation as well as the prefix, for a model serving an agent
 * that calls it several times per invocation. Only Claude models are cached;
 * any other model is left as it is.
 */
export function cacheConversation(model: Model<BaseModelConfig>): void {
  if (model instanceof CancellableAnthropicModel) model.updateConfig({ cacheConfig: CONVERSATION_CACHE });
}

/**
 * Builds the Strands model for a provider.
 *
 * Provider SDKs are imported statically so a missing dependency fails at
 * boot rather than silently routing traffic to a different provider. An
 * unknown provider throws {@link UnsupportedProviderError} instead of
 * falling back to Bedrock.
 */
export function createModel(config: AppConfig, override?: ModelPolicyOverride): Model<BaseModelConfig> {
  const provider = override?.provider ?? config.llm.defaultProvider;
  const modelId = override?.modelId ?? config.llm.defaultModel;
  // Always pin the output budget: SDK defaults are large (64k) and change
  // between versions, which would make per-call cost unbounded.
  const maxTokens = override?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const baseUrl = config.llm.baseUrl;
  const credentials = config.llm.credentials;

  switch (provider) {
    case 'openai':
      return new OpenAIModel({
        modelId,
        maxTokens,
        ...(credentials?.openaiApiKey ? { apiKey: credentials.openaiApiKey } : {}),
        ...(baseUrl ? { clientConfig: { baseURL: baseUrl } } : {}),
      });
    case 'anthropic':
      return new CancellableAnthropicModel({
        modelId,
        maxTokens,
        ...(credentials?.anthropicApiKey ? { apiKey: credentials.anthropicApiKey } : {}),
        ...(baseUrl ? { clientConfig: { baseURL: baseUrl } } : {}),
      });
    case 'custom':
      // Most provider-agnostic gateways (LiteLLM, MiniMax) expose an
      // Anthropic-compatible surface, so custom endpoints speak that protocol.
      if (!baseUrl) throw new Error("provider 'custom' requires llm.baseUrl");
      return new CancellableAnthropicModel({
        modelId,
        maxTokens,
        ...(credentials?.customApiKey ? { apiKey: credentials.customApiKey } : {}),
        clientConfig: { baseURL: baseUrl },
      });
    case 'bedrock':
      return new BedrockModel({
        modelId,
        maxTokens,
        ...(credentials?.bedrock
          ? {
              region: credentials.bedrock.region,
              clientConfig: {
                region: credentials.bedrock.region,
                credentials: {
                  accessKeyId: credentials.bedrock.accessKeyId,
                  secretAccessKey: credentials.bedrock.secretAccessKey,
                },
              },
            }
          : {}),
      });
    default:
      throw new UnsupportedProviderError(provider);
  }
}
