import { BedrockModel, type Model, type BaseModelConfig } from '@strands-agents/sdk';
import type { Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';
import { AnthropicModel, type AnthropicModelOptions } from '@strands-agents/sdk/models/anthropic';
import type { CacheConfig } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import type { Dispatcher } from 'undici';
import {
  DEFAULT_MAX_TOKENS,
  endpointDispatcher,
  providerConnectionPolicy,
  providerOutboundPolicy,
  type ProviderConnectionPolicy,
} from '../llm/router.js';
import { endpointKind, isAzureOpenAiEndpoint, providerBaseUrl, sdkEndpoint } from '../llm/provider-endpoint.js';
import { isTransientHttpStatus } from '../llm/provider-error.js';
import { withDispatcher } from '../security/outbound-url.js';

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
 * The `fetch` of a provider SDK client, matching the router's provider
 * calls: a redirect fails the request instead of being followed, because
 * following one replays the prompt and the key (undici strips only
 * `Authorization` across origins, never `x-api-key` or `api-key`) to the host
 * the endpoint names. Connections go through `dispatcher` when one is given
 * (see {@link endpointDispatcher}).
 *
 * The SDKs resend every 5xx on their own unless the response says
 * `x-should-retry: false`. A 5xx that {@link isTransientHttpStatus} calls
 * permanent (a 501 says the server cannot serve the request, however often
 * it is sent) is marked so, unless the server said itself whether to retry.
 * Transient failures, and the SDKs' own rules for a 4xx, are left to the
 * SDKs' bounded retry.
 */
function providerFetch(dispatcher: Dispatcher | undefined): typeof fetch {
  return async (input, init) => withRetryVerdict(await fetch(input, withDispatcher({ ...init, redirect: 'error' }, dispatcher)));
}

/** Header the Anthropic and OpenAI SDKs obey over their own status-based retry rule. */
const SHOULD_RETRY_HEADER = 'x-should-retry';

/** `response`, marked `x-should-retry: false` when it is a 5xx a resend cannot fix and the server did not say. */
function withRetryVerdict(response: Response): Response {
  if (response.status < 500 || isTransientHttpStatus(response.status) || response.headers.has(SHOULD_RETRY_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.set(SHOULD_RETRY_HEADER, 'false');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Connection policies, one per value of the private-network switch, so every
 * model built under a policy shares one pinned dispatcher and its connection
 * pool rather than opening one per agent.
 */
const connectionPolicies = new Map<boolean, ProviderConnectionPolicy>();

/** The connection policy of the server's provider calls; see {@link providerOutboundPolicy}. */
function connectionPolicyOf(config: AppConfig): ProviderConnectionPolicy {
  const policy = providerOutboundPolicy(config.server);
  const allowPrivate = policy.allowPrivateNetworks === true;
  let connection = connectionPolicies.get(allowPrivate);
  if (!connection) {
    connection = providerConnectionPolicy(policy);
    connectionPolicies.set(allowPrivate, connection);
  }
  return connection;
}

/**
 * Strands' Anthropic model whose HTTP requests stop when the call is
 * cancelled. Strands 1.28 passes a stream's `cancelSignal` to the agent loop
 * but not to the Anthropic client, so a cancelled or timed-out call kept its
 * request open (and its caller waiting) until Claude finished answering. The
 * client's `fetch` here carries the signal of the call in flight. Like every
 * agent model's, it never follows a redirect, and connects through
 * `dispatcher` when one is given (see {@link providerFetch}).
 *
 * One instance serves one agent, whose model calls never overlap.
 */
export class CancellableAnthropicModel extends AnthropicModel {
  private readonly inFlight: { signal: AbortSignal | undefined };

  constructor(options: AnthropicModelOptions, dispatcher?: Dispatcher) {
    const inFlight: { signal: AbortSignal | undefined } = { signal: undefined };
    const send = providerFetch(dispatcher);
    const cancellableFetch: typeof fetch = (input, init) => {
      const signals = [init?.signal, inFlight.signal].filter((signal): signal is AbortSignal => signal instanceof AbortSignal);
      return send(input, signals.length > 0 ? { ...init, signal: AbortSignal.any(signals) } : init);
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
 * The environment variable each provider SDK reads extra request headers
 * from, one `Name: value` per line, and adds to every request whatever host
 * the client calls. Agent models never read them themselves.
 */
const SDK_HEADER_VARIABLES = { anthropic: 'ANTHROPIC_CUSTOM_HEADERS', openai: 'OPENAI_CUSTOM_HEADERS' } as const;

/**
 * Headers kept from {@link SDK_HEADER_VARIABLES} even on a custom endpoint:
 * `anthropic-version` names the revision of the Messages protocol the
 * endpoint is spoken to in, not an account, and removing it would also remove
 * the SDK's own default, leaving the request without a version.
 */
const PROTOCOL_HEADERS: ReadonlySet<string> = new Set(['anthropic-version']);

/**
 * Default headers for a client of `sdk` that calls a custom endpoint:
 * `headers`, with every header the SDK would add from its environment
 * variable ({@link SDK_HEADER_VARIABLES}) removed. Both SDKs read that
 * variable whatever their options say, and an SDK removes a header whose
 * default value is null, so each name is given here as null, spelled as the
 * variable spells it (the Anthropic SDK merges the two by exact name).
 * `headers` comes last, so a key header the variable also names is still
 * sent with the custom key. The variable is read per client, as the SDKs
 * read it.
 */
function customEndpointHeaders(sdk: keyof typeof SDK_HEADER_VARIABLES, headers: Record<string, string | null>): Record<string, string | null> {
  const removed: Record<string, null> = {};
  for (const line of (process.env[SDK_HEADER_VARIABLES[sdk]] ?? '').split('\n')) {
    const colon = line.indexOf(':');
    const name = colon < 0 ? '' : line.slice(0, colon).trim();
    if (name && !PROTOCOL_HEADERS.has(name.toLowerCase())) removed[name] = null;
  }
  return { ...removed, ...headers };
}

/**
 * OpenAI client options for a custom endpoint: the `OpenAI-Organization` and
 * `OpenAI-Project` headers the SDK would fill from `OPENAI_ORG_ID` and
 * `OPENAI_PROJECT_ID` name the server's OpenAI account, so a custom endpoint
 * never gets them.
 */
const OPENAI_NO_ACCOUNT = { organization: null, project: null } as const;

/**
 * An OpenAI model for an Azure OpenAI endpoint. Azure takes an API key in the
 * `api-key` header, so the SDK's `Authorization: Bearer` is always dropped (a
 * null header is removed by the SDK): without a key of its own, the SDK would
 * otherwise send `OPENAI_API_KEY` from the environment to this endpoint. Calls
 * use Chat Completions, which every Azure OpenAI API version serves, rather
 * than the Responses API that deployment URLs do not. A `custom` endpoint
 * gets none of the OpenAI account's environment settings
 * ({@link OPENAI_NO_ACCOUNT}, {@link customEndpointHeaders}); the `openai`
 * provider's own endpoint keeps them.
 */
function azureOpenAiModel(
  modelId: string,
  maxTokens: number,
  apiKey: string | undefined,
  baseUrl: string,
  provider: 'openai' | 'custom',
  dispatcher: Dispatcher | undefined,
): OpenAIModel {
  const keyHeaders = { ...(apiKey ? { 'api-key': apiKey } : {}), Authorization: null };
  return new OpenAIModel({
    api: 'chat',
    modelId,
    maxTokens,
    ...(apiKey ? { apiKey } : {}),
    clientConfig: {
      ...sdkEndpoint(baseUrl, 'openai'),
      fetch: providerFetch(dispatcher),
      ...(provider === 'custom'
        ? { ...OPENAI_NO_ACCOUNT, defaultHeaders: customEndpointHeaders('openai', keyHeaders) }
        : { defaultHeaders: keyHeaders }),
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
 * a third-party host. Nor does it get the vendor's other account settings
 * from the environment: the headers of `ANTHROPIC_CUSTOM_HEADERS` (such as an
 * `anthropic-beta` default) or `OPENAI_CUSTOM_HEADERS`, or the OpenAI
 * organization and project, which belong to the vendor's own endpoint.
 * Connections go through `dispatcher` ({@link endpointDispatcher}).
 */
function customModel(modelId: string, maxTokens: number, apiKey: string, baseUrl: string, dispatcher: Dispatcher | undefined): Model<BaseModelConfig> {
  switch (endpointKind(baseUrl)) {
    case 'azure-openai':
      return azureOpenAiModel(modelId, maxTokens, apiKey, baseUrl, 'custom', dispatcher);
    case 'anthropic':
      // The router and its connection test send the key as x-api-key; the
      // SDK would send it as a bearer token, which a gateway may not accept.
      return new CancellableAnthropicModel({
        modelId,
        maxTokens,
        apiKey,
        clientConfig: {
          ...sdkEndpoint(baseUrl, 'anthropic'),
          defaultHeaders: customEndpointHeaders('anthropic', { 'x-api-key': apiKey, Authorization: null }),
        },
      }, dispatcher);
    case 'openai':
      return new OpenAIModel({
        api: 'chat',
        modelId,
        maxTokens,
        apiKey,
        clientConfig: {
          ...sdkEndpoint(baseUrl, 'openai'),
          fetch: providerFetch(dispatcher),
          ...OPENAI_NO_ACCOUNT,
          defaultHeaders: customEndpointHeaders('openai', { Authorization: `Bearer ${apiKey}` }),
        },
      });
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
 * A custom endpoint gets no vendor setting from the environment (see
 * {@link customModel}). Calls never follow a redirect, and an endpoint other
 * than a vendor's own API is held to the server's outbound policy, through
 * the same pinned dispatcher as the router's ({@link endpointDispatcher}).
 *
 * @throws Error when the custom provider has no base URL or no custom key:
 *   like the router, the agent path never calls a custom endpoint without
 *   its own key.
 * @throws ProviderError of kind `configuration` when the endpoint fails the
 *   outbound policy, such as a private address in production.
 */
export function createModel(config: AppConfig, override?: ModelPolicyOverride): Model<BaseModelConfig> {
  const provider = override?.provider ?? config.llm.defaultProvider;
  const modelId = override?.modelId ?? config.llm.defaultModel;
  // Always pin the output budget: SDK defaults are large (64k) and change
  // between versions, which would make per-call cost unbounded.
  const maxTokens = override?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const credentials = config.llm.credentials;
  const configuredBases = { configured: config.llm.baseUrls };
  const dispatcherOf = (baseUrl: string): Dispatcher | undefined => endpointDispatcher(provider, baseUrl, connectionPolicyOf(config));

  switch (provider) {
    case 'openai': {
      const baseUrl = providerBaseUrl('openai', configuredBases);
      const dispatcher = dispatcherOf(baseUrl);
      if (isAzureOpenAiEndpoint(baseUrl)) {
        return azureOpenAiModel(modelId, maxTokens, credentials?.openaiApiKey ?? process.env['OPENAI_API_KEY'], baseUrl, 'openai', dispatcher);
      }
      return new OpenAIModel({
        api: 'chat',
        modelId,
        maxTokens,
        ...(credentials?.openaiApiKey ? { apiKey: credentials.openaiApiKey } : {}),
        clientConfig: { ...sdkEndpoint(baseUrl, 'openai'), fetch: providerFetch(dispatcher) },
      });
    }
    case 'anthropic': {
      const baseUrl = providerBaseUrl('anthropic', configuredBases);
      return new CancellableAnthropicModel({
        modelId,
        maxTokens,
        ...(credentials?.anthropicApiKey ? { apiKey: credentials.anthropicApiKey } : {}),
        clientConfig: sdkEndpoint(baseUrl, 'anthropic'),
      }, dispatcherOf(baseUrl));
    }
    case 'custom': {
      const baseUrl = providerBaseUrl('custom', configuredBases);
      if (!baseUrl) throw new Error("provider 'custom' requires llm.baseUrls.custom or LLM_BASE_URL");
      const apiKey = credentials?.customApiKey;
      if (!apiKey) throw new Error("provider 'custom' requires llm.credentials.customApiKey");
      return customModel(modelId, maxTokens, apiKey, baseUrl, dispatcherOf(baseUrl));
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
