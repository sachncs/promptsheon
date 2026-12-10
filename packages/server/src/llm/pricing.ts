/**
 * Model pricing — the single source of truth for converting token usage
 * into USD. Every cost surface (router, gateway, executor, metrics hooks)
 * must go through {@link computeCostUsd} so totals agree everywhere.
 *
 * Prices are USD per million tokens, copied from the provider's published
 * price list. Add a model only with prices verified against that list and
 * record the date in {@link PRICE_TABLE_VERSION}.
 */

/** Date the price table was last verified against provider price lists. */
export const PRICE_TABLE_VERSION = '2026-12-09';

const TOKENS_PER_MILLION = 1_000_000;

/** Per-million-token prices for one prompt-length tier. */
export interface TierPrice {
  readonly input: number;
  readonly output: number;
  /** Prompt-cache write with the default five-minute TTL. */
  readonly cacheWrite: number;
  readonly cacheRead: number;
}

/** Pricing for one model, optionally with a long-prompt tier. */
export interface ModelPrice {
  readonly base: TierPrice;
  /** Applies when the whole prompt (input + cache read + cache write) exceeds `thresholdTokens`. */
  readonly longPrompt?: TierPrice & { readonly thresholdTokens: number };
}

/** Token usage reported by a provider for one call or an aggregate of calls. */
export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
}

const FREE: TierPrice = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };

const PRICES: ReadonlyMap<string, ModelPrice> = new Map<string, ModelPrice>([
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview
  [
    'claude-haiku-5-5',
    {
      base: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
      longPrompt: { thresholdTokens: 100_000, input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 },
    },
  ],
  // Credential-free simulator used in development and tests.
  ['promptsheon-simulator', { base: FREE }],
]);

/** Cloud-platform model ids that wrap the provider id (Bedrock, Vertex). */
const PLATFORM_PREFIXES = ['global.anthropic.', 'us.anthropic.', 'eu.anthropic.', 'anthropic.'] as const;

function normalizeModelId(modelId: string): string {
  const prefix = PLATFORM_PREFIXES.find((candidate) => modelId.startsWith(candidate));
  return prefix ? modelId.slice(prefix.length) : modelId;
}

/** Returns the price entry for a model, or `undefined` when it is not priced. */
export function priceFor(modelId: string): ModelPrice | undefined {
  return PRICES.get(normalizeModelId(modelId));
}

/** True when {@link computeCostUsd} can price the model. */
export function isPriced(modelId: string): boolean {
  return priceFor(modelId) !== undefined;
}

/** Providers that never bill: the credential-free simulator and test doubles. */
const FREE_PROVIDERS: ReadonlySet<string> = new Set(['simulated', 'scripted']);

/** True for a provider that never bills, so its calls need no spend accounting. */
export function isFreeProvider(provider: string): boolean {
  return FREE_PROVIDERS.has(provider);
}

/**
 * True when spend on `modelId` can be measured: the model is in the price
 * table or its provider is free. Cost caps can only bind such models.
 */
export function hasVerifiedPrice(provider: string, modelId: string): boolean {
  return isFreeProvider(provider) || isPriced(modelId);
}

/** Error message for a call refused because its model has no verified price. */
export function unpricedModelMessage(modelId: string): string {
  return `no verified price for ${modelId}; cost caps cannot be enforced`;
}

/**
 * Converts token usage into USD.
 *
 * Returns `undefined` for a model with no verified price so callers can
 * distinguish "free" from "unknown"; budget enforcement must treat
 * `undefined` as a failure, not as zero.
 */
export function computeCostUsd(modelId: string, usage: TokenUsage): number | undefined {
  const price = priceFor(modelId);
  if (!price) return undefined;
  const cacheRead = usage.cacheReadInputTokens ?? 0;
  const cacheWrite = usage.cacheWriteInputTokens ?? 0;
  const promptTokens = usage.inputTokens + cacheRead + cacheWrite;
  const tier = price.longPrompt && promptTokens > price.longPrompt.thresholdTokens ? price.longPrompt : price.base;
  const micros =
    usage.inputTokens * tier.input +
    usage.outputTokens * tier.output +
    cacheRead * tier.cacheRead +
    cacheWrite * tier.cacheWrite;
  return micros / TOKENS_PER_MILLION;
}
