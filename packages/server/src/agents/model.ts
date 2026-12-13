import { BedrockModel, type Model, type BaseModelConfig } from '@strands-agents/sdk';
import type { Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';
import { AnthropicModel, type AnthropicModelOptions } from '@strands-agents/sdk/models/anthropic';
import type { CacheConfig } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import { DEFAULT_MAX_TOKENS } from '../llm/router.js';
import { endpointKind, isAzureOpenAiEndpoint, providerBaseUrl, sdkEndpoint } from '../llm/provider-endpoint.js';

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
 * An OpenAI model for an Azure OpenAI endpoint. Azure takes an API key in the
 * `api-key` header, so the SDK's `Authorization: Bearer` is always dropped (a
 * null header is removed by the SDK): without a key of its own, the SDK would
 * otherwise send `OPENAI_API_KEY` from the environment to this endpoint. Calls
 * use Chat Completions, which every Azure OpenAI API version serves, rather
 * than the Responses API that deployment URLs do not.
 */
function azureOpenAiModel(modelId: string, maxTokens: number, apiKey: string | undefined, baseUrl: string): OpenAIModel {
  return new OpenAIModel({
    api: 'chat',
    modelId,
    maxTokens,
    ...(apiKey ? { apiKey } : {}),
    clientConfig: {
      ...sdkEndpoint(baseUrl, 'openai'),
      defaultHeaders: { ...(apiKey ? { 'api-key': apiKey } : {}), Authorization: null },
    },
  });
}

/**
 * The model for a custom endpoint, in the protocol the router speaks to it
 * (see {@link endpointKind}): Azure OpenAI, Anthropic Messages, or OpenAI
 * Chat Completions, which is what the router calls on any other endpoint.
 * The key is always the custom key, given explicitly and in the header the
 * router sends it in, so neither SDK falls back to `ANTHROPIC_API_KEY`,
 * `OPENAI_API_KEY` or a credential profile and sends the server's own key to
 * a third-party host.
 */
function customModel(modelId: string, maxTokens: number, apiKey: string, baseUrl: string): Model<BaseModelConfig> {
  switch (endpointKind(baseUrl)) {
    case 'azure-openai':
      return azureOpenAiModel(modelId, maxTokens, apiKey, baseUrl);
    case 'anthropic':
      // The router and its connection test send the key as x-api-key; the
      // SDK would send it as a bearer token, which a gateway may not accept.
      return new CancellableAnthropicModel({
        modelId,
        maxTokens,
        apiKey,
        clientConfig: { ...sdkEndpoint(baseUrl, 'anthropic'), defaultHeaders: { 'x-api-key': apiKey, Authorization: null } },
      });
    case 'openai':
      return new OpenAIModel({ api: 'chat', modelId, maxTokens, apiKey, clientConfig: sdkEndpoint(baseUrl, 'openai') });
  }
}

/**
 * Builds the Strands model for a provider.
 *
 * Provider SDKs are imported statically so a missing dependency fails at
 * boot rather than silently routing traffic to a different provider. An
 * unknown provider throws {@link UnsupportedProviderError} instead of
 * falling back to Bedrock. The base URL is the provider's own, resolved by
 * {@link providerBaseUrl} exactly as the router resolves it: the provider's
 * entry in `llm.baseUrls`, then its environment variable, then its vendor
 * API. Another provider's base is never used, so a custom gateway configured
 * once never receives the Anthropic or OpenAI key of a node that overrides
 * the provider. The base is classified and normalised the way the router
 * does: a base URL's query is sent on every request, an Azure OpenAI base
 * gets its key in the `api-key` header, and an Anthropic base ending in
 * `/v1` is not given a second one. OpenAI models use Chat Completions, the
 * protocol the router calls every OpenAI endpoint with, which Azure and
 * OpenAI-compatible gateways serve where many do not serve the Responses API.
 *
 * @throws Error when the custom provider has no base URL or no custom key:
 *   like the router, the agent path never calls a custom endpoint without
 *   its own key.
 */
export function createModel(config: AppConfig, override?: ModelPolicyOverride): Model<BaseModelConfig> {
  const provider = override?.provider ?? config.llm.defaultProvider;
  const modelId = override?.modelId ?? config.llm.defaultModel;
  // Always pin the output budget: SDK defaults are large (64k) and change
  // between versions, which would make per-call cost unbounded.
  const maxTokens = override?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const credentials = config.llm.credentials;
  const configuredBases = { configured: config.llm.baseUrls };

  switch (provider) {
    case 'openai': {
      const baseUrl = providerBaseUrl('openai', configuredBases);
      if (isAzureOpenAiEndpoint(baseUrl)) {
        return azureOpenAiModel(modelId, maxTokens, credentials?.openaiApiKey ?? process.env['OPENAI_API_KEY'], baseUrl);
      }
      return new OpenAIModel({
        api: 'chat',
        modelId,
        maxTokens,
        ...(credentials?.openaiApiKey ? { apiKey: credentials.openaiApiKey } : {}),
        clientConfig: sdkEndpoint(baseUrl, 'openai'),
      });
    }
    case 'anthropic': {
      return new CancellableAnthropicModel({
        modelId,
        maxTokens,
        ...(credentials?.anthropicApiKey ? { apiKey: credentials.anthropicApiKey } : {}),
        clientConfig: sdkEndpoint(providerBaseUrl('anthropic', configuredBases), 'anthropic'),
      });
    }
    case 'custom': {
      const baseUrl = providerBaseUrl('custom', configuredBases);
      if (!baseUrl) throw new Error("provider 'custom' requires llm.baseUrls.custom or LLM_BASE_URL");
      const apiKey = credentials?.customApiKey;
      if (!apiKey) throw new Error("provider 'custom' requires llm.credentials.customApiKey");
      return customModel(modelId, maxTokens, apiKey, baseUrl);
    }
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
