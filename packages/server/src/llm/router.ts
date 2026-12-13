import { z } from 'zod';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandOutput,
} from '@aws-sdk/client-bedrock-runtime';
import { LlmProviderSchema, type AppConfig, type LlmBaseUrls, type LlmCredentials } from '@promptsheon/shared';
import { computeCostUsd, isPriced, unpricedModelMessage } from './pricing.js';
import {
  estimateTokens,
  mapAnthropicStopReason,
  mapBedrockStopReason,
  mapOpenAiFinishReason,
  rejectsSamplingParameters,
  type ChatTurn,
  type LlmStopReason,
  type LlmStreamChunk,
} from './completion-types.js';
import { fetchProvider, readProviderJson } from './provider-http.js';
import {
  DEFAULT_RETRY_POLICY,
  ProviderError,
  classifyHttpStatus,
  type BilledUsage,
  type RetryPolicy,
} from './provider-error.js';
import type { Dispatcher } from 'undici';
import { pinnedDispatcher, validateOutboundUrl, type OutboundUrlPolicy } from '../security/outbound-url.js';
import { parseAnthropicStream, parseOpenAiStream } from './streams.js';
import { endpointProtocol, openAiKeyHeader, providerBaseUrl, providerResourceUrl, VENDOR_API_BASES, type ProviderResource } from './provider-endpoint.js';

export type { ChatTurn, LlmStopReason, LlmStreamChunk } from './completion-types.js';

/** Zod schema for a provider probe request; a key is required for every provider except Bedrock. */
export const LlmProbeRequestSchema = z.object({
  provider: LlmProviderSchema,
  model: z.string().min(1, 'Model name is required'),
  apiKey: z.string().min(1).optional(),
  bedrock: z
    .object({
      region: z.string().min(1),
      accessKeyId: z.string().min(1),
      secretAccessKey: z.string().min(1),
    })
    .optional(),
  // The endpoint to test, in place of the provider's configured one (see
  // providerBaseUrl). Required when provider === 'custom'.
  baseUrl: z.string().url().optional(),
}).superRefine((value, context) => {
  if (value.provider !== 'bedrock' && !value.apiKey) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'API key is required for this provider', path: ['apiKey'] });
  }
});

/** Provider, model and credentials to test with a minimal call during onboarding. */
export type LlmProbeRequest = z.infer<typeof LlmProbeRequestSchema>;

/** Outcome of a provider probe: latency and model, or that the probe was skipped and why. */
export interface LlmProbeResult {
  latencyMs: number;
  model: string;
  skipped?: boolean;
  skipReason?: string;
}

/**
 * Default output budget. Adaptive-thinking models spend `max_tokens` on
 * reasoning before the answer, so a small default truncates real outputs.
 */
export const DEFAULT_MAX_TOKENS = 8192;

/** Per-attempt timeout for completions and streams. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

const PROBE_TIMEOUT_MS = 8_000;

/**
 * One completion request: prompt, model, provider, sampling and token limits, cancellation signal
 * and optional per-request base URL and key.
 */
export interface LlmCompleteRequest {
  /**
   * The input as one text. Sent as the single user turn unless `turns` is
   * given; either way it is what token estimates are made from.
   */
  prompt: string;
  /** System instructions, sent in the provider's own system slot. */
  system?: string;
  /** The conversation to send instead of `prompt` as one user turn. */
  turns?: readonly ChatTurn[];
  model: string;
  /** Sampling temperature; omitted from the wire request for models that reject it. */
  temperature: number;
  provider: string;
  /** Output token budget including reasoning; defaults to {@link DEFAULT_MAX_TOKENS}. */
  maxTokens?: number;
  signal?: AbortSignal | undefined;
  baseUrl?: string;
  apiKey?: string;
}

/**
 * A completion with token usage (including cache reads and writes), its priced cost, the model that
 * answered and the provider stop reason.
 */
export interface LlmCompleteResult {
  content: string;
  /** Total prompt tokens, including prompt-cache reads and writes. */
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from the prompt cache, when the provider reports them. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the prompt cache, when the provider reports them. */
  cacheWriteTokens?: number;
  /** Cost from the shared price table; 0 for a model without a verified price. */
  costUsd: number;
  model: string;
  /** Why generation stopped. Only `end_turn` and `stop_sequence` are complete answers. */
  stopReason: LlmStopReason;
}

/**
 * A completion that also says whether its token counts, and therefore its
 * cost, were estimated from characters because the provider reported no
 * usage (or only part of it).
 */
export interface FlaggedCompletion extends LlmCompleteResult {
  usageEstimated: boolean;
}

/** Construction options for {@link LlmRouter}. */
export interface LlmRouterOptions {
  /** Per-attempt request timeout; defaults to {@link DEFAULT_REQUEST_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Retry policy for transient failures; defaults to {@link DEFAULT_RETRY_POLICY}. */
  retry?: RetryPolicy;
  /**
   * Complete calls for models without a verified price, recording their cost
   * as zero. Defaults to false: such a call is refused before it reaches the
   * provider because its spend could not be measured.
   */
  allowUnpricedModels?: boolean;
  /**
   * Policy for every endpoint other than a vendor's own API (see
   * {@link endpointDispatcher}): a base URL supplied on a request and a
   * configured one alike must pass the outbound URL check, and their
   * connections refuse private addresses at connect time. Omit to trust every
   * base URL (tests).
   */
  outboundPolicy?: OutboundUrlPolicy;
  /**
   * Reads the configured credentials and base URLs at call time instead of
   * once at construction, so settings saved while the server runs (such as
   * the key entered during onboarding) take effect without a restart. Takes
   * precedence over the constructor's `credentials` and `baseUrls`.
   */
  configured?: () => { credentials?: LlmCredentials | undefined; baseUrls?: LlmBaseUrls | undefined };
}

interface ProviderCompletion {
  content: string;
  stopReason: LlmStopReason;
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

const TokenCount = z.number().nonnegative();

const UsageSchema = z.object({
  prompt_tokens: TokenCount.optional(),
  completion_tokens: TokenCount.optional(),
  input_tokens: TokenCount.optional(),
  output_tokens: TokenCount.optional(),
  cache_creation_input_tokens: TokenCount.nullish(),
  cache_read_input_tokens: TokenCount.nullish(),
  prompt_tokens_details: z.object({ cached_tokens: TokenCount.nullish() }).nullish(),
}).optional();

const OpenAiCompletionSchema = z.object({
  choices: z.array(z.object({
    message: z.object({ content: z.string().nullish() }),
    finish_reason: z.string().nullish(),
  })).min(1),
  usage: UsageSchema,
});

const AnthropicCompletionSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullish(),
  usage: UsageSchema,
});

type WireFormat = 'openai' | 'anthropic';

/** Where and how to call one HTTP provider. */
interface WireTarget {
  provider: string;
  format: WireFormat;
  label: string;
  url: string;
  headers: Record<string, string>;
  /** Set for an endpoint other than a vendor's own API under an outbound policy; see {@link endpointDispatcher}. */
  dispatcher?: Dispatcher;
}

/** The turns a request sends: its conversation, or its prompt as the one user turn. */
function conversationOf(req: LlmCompleteRequest): readonly ChatTurn[] {
  return req.turns ?? [{ role: 'user', content: req.prompt }];
}

/**
 * The URL of `resource` under a provider base URL; see
 * {@link providerResourceUrl}. An unparseable base is a configuration error.
 */
function providerUrl(provider: string, baseUrl: string, resource: ProviderResource): string {
  try {
    return providerResourceUrl(baseUrl, resource);
  } catch {
    throw configurationError(provider, 'baseUrl is not a valid URL');
  }
}

function configurationError(provider: string, message: string): ProviderError {
  return new ProviderError({ provider, kind: 'configuration', message });
}

/** The origins of the vendors' own APIs ({@link VENDOR_API_BASES}). */
const VENDOR_API_ORIGINS: ReadonlySet<string> = new Set(Object.values(VENDOR_API_BASES).map((base) => new URL(base).origin));

/** An outbound policy and the pinned dispatcher that enforces it at connect time. */
export interface ProviderConnectionPolicy {
  readonly policy: OutboundUrlPolicy;
  readonly dispatcher: Dispatcher;
}

/**
 * The outbound policy of the server's provider calls: private networks are
 * allowed where `server.allowPrivateNetworks` says so, and by default
 * everywhere but production, so a local gateway works in development.
 */
export function providerOutboundPolicy(server: Pick<AppConfig['server'], 'allowPrivateNetworks' | 'nodeEnv'>): OutboundUrlPolicy {
  return { allowPrivateNetworks: server.allowPrivateNetworks ?? server.nodeEnv !== 'production' };
}

/** Builds the {@link ProviderConnectionPolicy} of `policy`, with one pinned dispatcher whose connections are pooled. */
export function providerConnectionPolicy(policy: OutboundUrlPolicy): ProviderConnectionPolicy {
  return { policy, dispatcher: pinnedDispatcher(policy) };
}

/**
 * The dispatcher a provider call to `url` (a base URL or a resource under
 * one) connects through. A vendor's own API, whose host the server names
 * itself, keeps the default dispatcher. Every other endpoint, whether a
 * caller supplied it or an operator configured it (a custom gateway, an
 * Azure OpenAI or Foundry resource), must pass the literal policy check (an
 * IP literal is never looked up) and connects through the pinned dispatcher,
 * so a host checked when its URL was saved cannot later be rebound to a
 * private address and receive the key. Without a policy, every endpoint
 * keeps the default dispatcher.
 *
 * @throws ProviderError of kind `configuration` when the URL fails the policy.
 */
export function endpointDispatcher(provider: string, url: string, connection: ProviderConnectionPolicy | undefined): Dispatcher | undefined {
  if (!connection) return undefined;
  if (URL.canParse(url) && VENDOR_API_ORIGINS.has(new URL(url).origin)) return undefined;
  const checked = validateOutboundUrl(url, connection.policy);
  if (!checked.ok) throw configurationError(provider, `baseUrl refused: ${checked.reason}`);
  return connection.dispatcher;
}

function parseCompletion<T>(raw: unknown, schema: z.ZodType<T>, provider: string, label: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ProviderError({ provider, kind: 'protocol', message: `${label} returned an invalid completion payload` });
  }
  return parsed.data;
}

/**
 * Fields shared by the Anthropic and OpenAI usage blocks, folded into one
 * shape whose `promptTokens` includes cached tokens. Anthropic reports cache
 * reads and writes beside `input_tokens`; OpenAI counts cached tokens inside
 * `prompt_tokens` and breaks them out in `prompt_tokens_details`.
 */
function foldUsage(usage: z.infer<typeof UsageSchema>): Pick<ProviderCompletion, 'promptTokens' | 'completionTokens' | 'cacheReadTokens' | 'cacheWriteTokens'> {
  if (!usage) return {};
  const openAi = usage.input_tokens === undefined;
  const cacheRead = (openAi ? usage.prompt_tokens_details?.cached_tokens : usage.cache_read_input_tokens) ?? undefined;
  const cacheWrite = (openAi ? undefined : usage.cache_creation_input_tokens) ?? undefined;
  const output = usage.output_tokens ?? usage.completion_tokens;
  const promptTokens = openAi
    ? usage.prompt_tokens
    : (usage.input_tokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(output === undefined ? {} : { completionTokens: output }),
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
  };
}

/**
 * A refusal, content-filter stop or tool call is not an answer to a plain
 * text prompt; surfacing it as an empty success would hide the failure.
 */
function assertUsableStop(provider: string, stopReason: LlmStopReason, billed: BilledUsage): void {
  if (stopReason === 'refusal' || stopReason === 'content_filter') {
    throw new ProviderError({ provider, kind: 'refusal', message: `${provider} declined to answer (stop reason: ${stopReason})`, billed });
  }
  if (stopReason === 'tool_use') {
    throw new ProviderError({ provider, kind: 'unexpected_output', message: `${provider} requested a tool call but no tools were offered`, billed });
  }
}

const BedrockFailureSchema = z.object({ $metadata: z.object({ httpStatusCode: z.number().int() }) });

function bedrockStatus(cause: unknown): number | undefined {
  const parsed = BedrockFailureSchema.safeParse(cause);
  return parsed.success ? parsed.data.$metadata.httpStatusCode : undefined;
}

/** Maps an AWS SDK failure onto a {@link ProviderError}, keeping the SDK's HTTP status. */
function bedrockError(cause: unknown, signal?: AbortSignal): ProviderError {
  if (cause instanceof ProviderError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  if (signal?.aborted) {
    return new ProviderError({ provider: 'bedrock', kind: 'aborted', message: 'Bedrock request was cancelled', cause });
  }
  const status = bedrockStatus(cause);
  if (status !== undefined) {
    return new ProviderError({ provider: 'bedrock', kind: classifyHttpStatus(status), message: `Bedrock responded ${status}: ${message}`, statusCode: status, cause });
  }
  return new ProviderError({ provider: 'bedrock', kind: 'network', message: `Bedrock request failed: ${message}`, cause });
}

/**
 * Dispatches completions, streams and probes to the configured provider. Provider failures are
 * raised as typed `ProviderError`s, and transient ones are retried within the configured limits.
 * Each call goes to its provider's own base URL ({@link providerBaseUrl}), as agent models do.
 */
export class LlmRouter {
  private readonly timeoutMs: number;
  private readonly retry: RetryPolicy;
  private readonly allowUnpricedModels: boolean;
  private readonly connection: ProviderConnectionPolicy | undefined;
  private readonly configured: LlmRouterOptions['configured'];

  constructor(
    private readonly credentials?: LlmCredentials,
    private readonly baseUrls?: LlmBaseUrls,
    private readonly bedrockClient?: Pick<BedrockRuntimeClient, 'send'>,
    options: LlmRouterOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY;
    this.allowUnpricedModels = options.allowUnpricedModels ?? false;
    this.connection = options.outboundPolicy ? providerConnectionPolicy(options.outboundPolicy) : undefined;
    this.configured = options.configured;
  }

  /** Configured credentials, read live when the router was given a `configured` source. */
  private get liveCredentials(): LlmCredentials | undefined {
    return this.configured ? this.configured().credentials : this.credentials;
  }

  /** Configured base URLs, read live when the router was given a `configured` source. */
  private get liveBaseUrls(): LlmBaseUrls | undefined {
    return this.configured ? this.configured().baseUrls : this.baseUrls;
  }

  /** The base URL of a call to `provider`; see {@link providerBaseUrl}. */
  private baseFor(provider: 'anthropic' | 'openai', override: string | undefined): string {
    return providerBaseUrl(provider, { override, configured: this.liveBaseUrls });
  }

  /** The dispatcher of a call to `url` under this router's outbound policy; see {@link endpointDispatcher}. */
  private dispatcherFor(provider: string, url: string): Dispatcher | undefined {
    return endpointDispatcher(provider, url, this.connection);
  }

  async probe(req: LlmProbeRequest): Promise<LlmProbeResult> {
    const started = Date.now();
    switch (req.provider) {
      case 'openai': {
        const base = this.baseFor('openai', req.baseUrl);
        await this.probeHttp({
          provider: 'openai',
          label: 'OpenAI',
          url: providerUrl('openai', base, 'models'),
          method: 'GET',
          headers: openAiKeyHeader(req.apiKey ?? '', base),
        });
        return { latencyMs: Date.now() - started, model: req.model };
      }
      case 'anthropic': {
        // A base URL lets operators point at any Anthropic-compatible endpoint
        // (LiteLLM, MiniMax, custom proxy); without one the call goes to the API.
        const compatibleBase = this.baseFor('anthropic', req.baseUrl);
        if (compatibleBase === VENDOR_API_BASES.anthropic) {
          // The API's model lookup checks the key and the model without billing a message.
          await this.probeHttp({
            provider: 'anthropic',
            label: 'Anthropic',
            url: `${VENDOR_API_BASES.anthropic}/v1/models/${encodeURIComponent(req.model)}`,
            method: 'GET',
            headers: anthropicHeaders(req.apiKey ?? ''),
          });
        } else {
          // Compatible endpoints may not serve the model lookup, so they get a one-message probe.
          await this.probeHttp(this.anthropicProbe('anthropic', 'Anthropic', providerUrl('anthropic', compatibleBase, 'messages'), req));
        }
        return { latencyMs: Date.now() - started, model: req.model };
      }
      case 'bedrock':
        return this.probeBedrock(req, started);
      case 'custom':
        return this.probeCustom(req, started);
    }
  }

  /**
   * Issue a real completion against the named provider. Used by the
   * gateway after the cache misses and by the playground endpoint.
   *
   * Transient failures are retried with backoff; every failure is a
   * {@link ProviderError}. Token counts come from the provider's usage block
   * (falling back to a character estimate) and cost from the shared price
   * table in `pricing.ts`. A refusal or unexpected tool call throws; a
   * `max_tokens` truncation is returned with `stopReason` set so callers can
   * decide, and must not be cached as a complete answer.
   *
   * The result has exactly the {@link LlmCompleteResult} fields, because the
   * execution adapter validates that shape strictly; use
   * {@link completeWithEstimateFlag} to learn whether usage was estimated.
   */
  async complete(req: LlmCompleteRequest): Promise<LlmCompleteResult> {
    // The flag is dropped by naming it; the rest is the plain completion.
    const { usageEstimated: _estimated, ...result } = await this.completeWithEstimateFlag(req);
    return result;
  }

  /**
   * {@link complete}, also reporting whether either token count was a
   * character estimate.
   */
  async completeWithEstimateFlag(req: LlmCompleteRequest): Promise<FlaggedCompletion> {
    if (!this.allowUnpricedModels && !isPriced(req.model)) {
      throw configurationError(req.provider, unpricedModelMessage(req.model));
    }
    let result: ProviderCompletion;
    switch (req.provider) {
      case 'openai':
      case 'anthropic':
      case 'custom':
        result = await this.completeHttp(req);
        break;
      case 'bedrock':
        result = await this.completeBedrock(req);
        break;
      default:
        throw configurationError(req.provider, `unknown provider: ${req.provider}`);
    }
    const promptTokens = result.promptTokens ?? estimateTokens(req.prompt);
    const completionTokens = result.completionTokens ?? estimateTokens(result.content);
    const cacheRead = result.cacheReadTokens ?? 0;
    const cacheWrite = result.cacheWriteTokens ?? 0;
    const costUsd = computeCostUsd(req.model, {
      inputTokens: Math.max(0, promptTokens - cacheRead - cacheWrite),
      outputTokens: completionTokens,
      cacheReadInputTokens: cacheRead,
      cacheWriteInputTokens: cacheWrite,
    // Undefined only for a model allowed without a price, whose spend counts as zero.
    }) ?? 0;
    assertUsableStop(req.provider, result.stopReason, { costUsd, promptTokens, completionTokens });
    return {
      content: result.content,
      promptTokens,
      completionTokens,
      ...(result.cacheReadTokens === undefined ? {} : { cacheReadTokens: result.cacheReadTokens }),
      ...(result.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: result.cacheWriteTokens }),
      costUsd,
      model: req.model,
      stopReason: result.stopReason,
      usageEstimated: result.promptTokens === undefined || result.completionTokens === undefined,
    };
  }

  /**
   * Stream provider output as soon as it is available. Providers that do not
   * expose a streaming protocol are represented as one deterministic chunk.
   * The final chunk carries the provider's usage and stop reason, a refusal
   * included, so the caller sees it rather than an empty success; a stream
   * that ends early or reports an error raises a {@link ProviderError}. A
   * model without a verified price is refused, as in {@link complete}.
   */
  async *stream(req: LlmCompleteRequest): AsyncIterable<LlmStreamChunk> {
    if (!this.allowUnpricedModels && !isPriced(req.model)) {
      throw configurationError(req.provider, unpricedModelMessage(req.model));
    }
    switch (req.provider) {
      case 'openai':
      case 'anthropic':
      case 'custom': {
        const target = this.target(req);
        const response = await fetchProvider({
          provider: req.provider,
          label: target.label,
          url: target.url,
          headers: target.headers,
          body: JSON.stringify(this.requestBody(req, target.format, true)),
          signal: req.signal,
          timeoutMs: this.timeoutMs,
          retry: this.retry,
          dispatcher: target.dispatcher,
        });
        yield* target.format === 'anthropic'
          ? parseAnthropicStream(response, req.provider)
          : parseOpenAiStream(response, req.provider);
        return;
      }
      case 'bedrock': {
        const result = await this.completeWithEstimateFlag(req);
        yield {
          text: result.content,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          ...(result.cacheReadTokens === undefined ? {} : { cacheReadTokens: result.cacheReadTokens }),
          ...(result.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: result.cacheWriteTokens }),
          stopReason: result.stopReason,
          usageEstimated: result.usageEstimated,
          done: true,
        };
        return;
      }
      default:
        throw configurationError(req.provider, `unknown provider: ${req.provider}`);
    }
  }

  /**
   * Rough token estimator: ~4 chars per token. Used as a fallback
   * when the provider doesn't return usage metadata; the Strands
   * Agent path returns accurate counts.
   */
  static estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  /**
   * Resolves endpoint, credentials, wire format and connection policy for an
   * HTTP provider. A caller's base URL is checked before anything else, so a
   * refused one is reported as refused whatever else the request lacks.
   */
  private target(req: LlmCompleteRequest): WireTarget {
    if (req.baseUrl !== undefined) this.dispatcherFor(req.provider, req.baseUrl);
    const target = this.endpoint(req);
    const dispatcher = this.dispatcherFor(req.provider, target.url);
    return dispatcher ? { ...target, dispatcher } : target;
  }

  /** Endpoint, credentials and wire format for an HTTP provider, before any connection policy. */
  private endpoint(req: LlmCompleteRequest): WireTarget {
    if (req.baseUrl !== undefined && !req.apiKey) throw configurationError(req.provider, CALLER_KEY_MISSING);
    switch (req.provider) {
      case 'openai': {
        const base = this.baseFor('openai', req.baseUrl);
        const apiKey = callKey(req, () => this.liveCredentials?.openaiApiKey ?? process.env['OPENAI_API_KEY']);
        if (!apiKey) throw configurationError('openai', 'OpenAI API key missing');
        return { provider: 'openai', format: 'openai', label: 'OpenAI', url: providerUrl('openai', base, 'chat/completions'), headers: openAiHeaders(apiKey, base) };
      }
      case 'anthropic': {
        const base = this.baseFor('anthropic', req.baseUrl);
        const apiKey = callKey(req, () => this.liveCredentials?.anthropicApiKey ?? process.env['ANTHROPIC_API_KEY']);
        if (!apiKey) throw configurationError('anthropic', 'Anthropic API key missing');
        return { provider: 'anthropic', format: 'anthropic', label: 'Anthropic', url: providerUrl('anthropic', base, 'messages'), headers: anthropicHeaders(apiKey) };
      }
      default: {
        const base = providerBaseUrl('custom', { override: req.baseUrl, configured: this.liveBaseUrls }) ?? '';
        const apiKey = callKey(req, () => this.liveCredentials?.customApiKey);
        if (!base || !apiKey) throw configurationError('custom', 'Custom provider requires baseUrl + apiKey');
        return endpointProtocol(base) === 'anthropic'
          ? { provider: 'custom', format: 'anthropic', label: 'Custom', url: providerUrl('custom', base, 'messages'), headers: anthropicHeaders(apiKey) }
          : { provider: 'custom', format: 'openai', label: 'Custom', url: providerUrl('custom', base, 'chat/completions'), headers: openAiHeaders(apiKey, base) };
      }
    }
  }

  private requestBody(req: LlmCompleteRequest, format: WireFormat, stream: boolean): Record<string, unknown> {
    const sampling = rejectsSamplingParameters(req.model) ? {} : { temperature: req.temperature };
    const messages = conversationOf(req).map((turn) => ({ role: turn.role, content: turn.content }));
    if (format === 'anthropic') {
      return {
        model: req.model,
        max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...sampling,
        ...(stream ? { stream: true } : {}),
        ...(req.system ? { system: req.system } : {}),
        messages,
      };
    }
    return {
      model: req.model,
      ...sampling,
      ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      messages: req.system ? [{ role: 'system', content: req.system }, ...messages] : messages,
    };
  }

  private async completeHttp(req: LlmCompleteRequest): Promise<ProviderCompletion> {
    const target = this.target(req);
    const response = await fetchProvider({
      provider: target.provider,
      label: target.label,
      url: target.url,
      headers: target.headers,
      body: JSON.stringify(this.requestBody(req, target.format, false)),
      signal: req.signal,
      timeoutMs: this.timeoutMs,
      retry: this.retry,
      dispatcher: target.dispatcher,
    });
    const raw = await readProviderJson(response, target.provider, target.label);
    if (target.format === 'anthropic') {
      const data = parseCompletion(raw, AnthropicCompletionSchema, target.provider, target.label);
      return {
        // Thinking and other non-text blocks are not part of the answer.
        content: data.content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join(''),
        stopReason: mapAnthropicStopReason(data.stop_reason),
        ...foldUsage(data.usage),
      };
    }
    const data = parseCompletion(raw, OpenAiCompletionSchema, target.provider, target.label);
    const choice = data.choices[0];
    return {
      content: choice?.message.content ?? '',
      stopReason: mapOpenAiFinishReason(choice?.finish_reason),
      ...foldUsage(data.usage),
    };
  }

  private async completeBedrock(req: LlmCompleteRequest): Promise<ProviderCompletion> {
    const credentials = this.liveCredentials?.bedrock;
    const region = credentials?.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'];
    if (!region && !this.bedrockClient) {
      throw configurationError('bedrock', 'Bedrock region is required; configure llm.credentials.bedrock.region or AWS_REGION');
    }

    const client = this.bedrockClient ?? new BedrockRuntimeClient({
      region: region ?? '',
      ...(credentials
        ? {
            credentials: {
              accessKeyId: credentials.accessKeyId,
              secretAccessKey: credentials.secretAccessKey,
            },
          }
        : {}),
    });
    let response: ConverseCommandOutput;
    try {
      response = await client.send(
        new ConverseCommand({
          modelId: req.model,
          messages: conversationOf(req).map((turn) => ({ role: turn.role, content: [{ text: turn.content }] })),
          ...(req.system ? { system: [{ text: req.system }] } : {}),
          inferenceConfig: {
            maxTokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
            ...(rejectsSamplingParameters(req.model) ? {} : { temperature: req.temperature }),
          },
        }),
        req.signal ? { abortSignal: req.signal } : undefined,
      );
    } catch (cause) {
      throw bedrockError(cause, req.signal);
    }
    const usage = response.usage;
    const cacheRead = usage?.cacheReadInputTokens;
    const cacheWrite = usage?.cacheWriteInputTokens;
    return {
      content: (response.output?.message?.content ?? [])
        .flatMap((block) => 'text' in block && typeof block.text === 'string' ? [block.text] : [])
        .join(''),
      stopReason: mapBedrockStopReason(response.stopReason),
      ...(typeof usage?.inputTokens === 'number' ? { promptTokens: usage.inputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0) } : {}),
      ...(typeof usage?.outputTokens === 'number' ? { completionTokens: usage.outputTokens } : {}),
      ...(typeof cacheRead === 'number' ? { cacheReadTokens: cacheRead } : {}),
      ...(typeof cacheWrite === 'number' ? { cacheWriteTokens: cacheWrite } : {}),
    };
  }

  private probeHttp(
    request: { provider: string; label: string; url: string; method?: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
  ): Promise<Response> {
    return fetchProvider({ ...request, timeoutMs: PROBE_TIMEOUT_MS, dispatcher: this.dispatcherFor(request.provider, request.url) });
  }

  private anthropicProbe(provider: string, label: string, url: string, req: LlmProbeRequest) {
    return {
      provider,
      label,
      url,
      headers: anthropicHeaders(req.apiKey ?? ''),
      body: JSON.stringify({ model: req.model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }),
    };
  }

  private probeBedrock(req: LlmProbeRequest, started: number): Promise<LlmProbeResult> {
    if (!req.bedrock) throw configurationError('bedrock', 'Bedrock credentials are required');
    if (!/^[a-z]{2}-[a-z]+-\d+$/.test(req.bedrock.region)) {
      throw configurationError('bedrock', 'Bedrock region looks invalid (expected format: us-east-1)');
    }
    return Promise.resolve({
      latencyMs: Date.now() - started,
      model: req.model,
      skipped: true,
      skipReason: 'Bedrock signing requires the AWS SDK; credentials are recorded and will be validated on first invocation.',
    });
  }

  private async probeCustom(req: LlmProbeRequest, started: number): Promise<LlmProbeResult> {
    if (!req.baseUrl) throw configurationError('custom', 'Custom provider requires a baseUrl');
    const base = req.baseUrl;
    // Custom providers use the Anthropic probe format (POST /v1/messages
    // with x-api-key) or the OpenAI-compatible model-list probe; see
    // providerUrl for the base URLs accepted.
    if (endpointProtocol(base) === 'anthropic') {
      await this.probeHttp(this.anthropicProbe('custom', 'Custom endpoint', providerUrl('custom', base, 'messages'), req));
    } else {
      await this.probeHttp({
        provider: 'custom',
        label: 'Custom endpoint',
        url: providerUrl('custom', base, 'models'),
        method: 'GET',
        headers: openAiKeyHeader(req.apiKey ?? '', base),
      });
    }
    return { latencyMs: Date.now() - started, model: req.model };
  }
}

/**
 * Why a call naming its own `baseUrl` without its own `apiKey` is refused:
 * the server's stored or environment key goes only to the provider's own
 * endpoint, so a caller cannot point it at a host of its choosing.
 */
export const CALLER_KEY_MISSING = 'a caller-supplied baseUrl needs a caller-supplied apiKey; the server\'s own key is never sent to a caller\'s endpoint';

/**
 * The key a call sends: the caller's own, or else the server's stored or
 * environment key. A call with a caller-supplied `baseUrl` always has a key
 * of its own by now ({@link CALLER_KEY_MISSING}). Empty when there is none,
 * which the caller refuses as a configuration error.
 */
function callKey(req: LlmCompleteRequest, serverKey: () => string | undefined): string {
  return req.apiKey ?? serverKey() ?? '';
}

/** Headers of an OpenAI-format call: the key in the header `baseUrl`'s endpoint takes it in, and a JSON body. */
function openAiHeaders(apiKey: string, baseUrl: string): Record<string, string> {
  return { ...openAiKeyHeader(apiKey, baseUrl), 'content-type': 'application/json' };
}

function anthropicHeaders(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
}
