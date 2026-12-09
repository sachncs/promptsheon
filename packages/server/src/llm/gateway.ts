import { computeCostUsd } from './pricing.js';
import { createHash } from 'node:crypto';
import { LlmRouter, type LlmCompleteRequest } from '../llm/router.js';
import { isNormalStop, type LlmStopReason, type LlmStreamChunk } from './completion-types.js';
import { countsAgainstCircuit, isRequestFault } from './provider-error.js';
import { CircuitBreaker } from '../application/execution-resilience.js';

/**
 * ResponseCache — content-hash-keyed response cache for the
 * promptsheon gateway. Same prompt + same model + same temperature
 * + same provider → same hash → cache hit.
 *
 * Storage is a Map (process-local, LRU-bounded) plus an optional
 * SQLite-backed secondary tier so the cache survives restarts.
 * Cache keys never include PII fields; the caller is responsible
 * for redacting inputs before calling .get / .set.
 */
export interface CacheEntry {
  hash: string;
  prompt: string;
  model: string;
  temperature: number;
  provider: string;
  baseUrl?: string;
  content: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  createdAt: string;
}

/**
 * Fields that identify a cacheable completion. `scopeId` keeps tenants and actors apart so one
 * cannot read another's cached response.
 */
export interface CacheLookup {
  prompt: string;
  model: string;
  temperature: number;
  provider: string;
  /** Output token budget; part of the cache key because it changes the answer. */
  maxTokens?: number;
  /** Optional endpoint identity for custom OpenAI/Anthropic-compatible providers. */
  baseUrl?: string;
  /** Tenant or actor namespace; responses must never cross this boundary. */
  scopeId?: string;
}

/**
 * Storage port behind {@link ResponseCache}: keyed get, set, delete, clear, size and trim, so
 * memory and persistent stores are interchangeable.
 */
export interface ResponseCacheStore {
  get(hash: string): CacheEntry | null;
  set(entry: CacheEntry): void;
  delete(hash: string): void;
  clear(): void;
  size(): number;
  trim(maxEntries: number): void;
}

function cacheKey(input: CacheLookup): string {
  // Deterministic: same prompt + model + temperature → same hash,
  // regardless of which provider the caller first tried. The
  // fallback chain is an implementation detail of the gateway;
  // the cache is keyed on what the caller asked for so a hit
  // returns the cached provider transparently.
  const payload = JSON.stringify({
    model: input.model,
    prompt: input.prompt,
    temperature: input.temperature,
    maxTokens: input.maxTokens ?? null,
    provider: input.provider,
    baseUrl: input.baseUrl ?? null,
    scopeId: input.scopeId ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Bounded least-recently-used cache of completions, keyed by {@link CacheLookup}. Reports hit and
 * miss metrics.
 */
export class ResponseCache {
  private readonly store = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;

  constructor(
    maxEntries = 1024,
    private readonly persistentStore?: ResponseCacheStore,
    private readonly maxAgeMs = Number.POSITIVE_INFINITY,
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be positive');
    if (!(maxAgeMs > 0)) throw new Error('maxAgeMs must be positive');
    this.maxEntries = maxEntries;
  }

  /**
   * Lookup a cached response. Returns `null` on miss. Updates LRU
   * order on hit.
   */
  get(input: CacheLookup): CacheEntry | null {
    const hash = cacheKey(input);
    const entry = this.store.get(hash);
    if (entry && this.isExpired(entry)) {
      this.store.delete(hash);
      this.persistentStore?.delete(hash);
      this.misses += 1;
      return null;
    }
    if (!entry) {
      const persisted = this.persistentStore?.get(hash) ?? null;
      if (!persisted) {
        this.misses += 1;
        return null;
      }
      if (this.isExpired(persisted)) {
        this.persistentStore?.delete(hash);
        this.misses += 1;
        return null;
      }
      this.remember(hash, persisted);
      this.hits += 1;
      return persisted;
    }
    // Refresh LRU order.
    this.store.delete(hash);
    this.store.set(hash, entry);
    this.hits += 1;
    return entry;
  }

  /**
   * Insert an entry. If the cache is at capacity, evict the
   * least-recently-used entry (Map iteration order is insertion
   * order; we delete + re-insert on hit; oldest unreferenced
   * entry is first on insertion order).
   */
  set(input: CacheLookup & Omit<CacheEntry, 'hash' | 'createdAt'>, keyInput: CacheLookup = input): CacheEntry {
    const hash = cacheKey(keyInput);
    const entry: CacheEntry = { ...input, hash, createdAt: new Date().toISOString() };
    this.remember(hash, entry);
    this.persistentStore?.set(entry);
    this.persistentStore?.trim(this.maxEntries);
    return entry;
  }

  size(): number {
    return this.persistentStore?.size() ?? this.store.size;
  }

  metrics(): { hits: number; misses: number } {
    return { hits: this.hits, misses: this.misses };
  }

  clear(): void {
    this.store.clear();
    this.persistentStore?.clear();
  }

  private isExpired(entry: CacheEntry): boolean {
    return Date.now() - Date.parse(entry.createdAt) >= this.maxAgeMs;
  }

  private remember(hash: string, entry: CacheEntry): void {
    if (this.store.has(hash)) this.store.delete(hash);
    this.store.set(hash, entry);
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
  }
}

/** Exposed for tests so callers can verify the cache key directly. */
export { cacheKey };

/**
 * FallbackChain — sequential provider fallback. Tries providers
 * in declared order; on any non-recoverable failure, retries
 * with the next provider. Used by the gateway so a single
 * upstream outage doesn't take the platform offline.
 */
export class FallbackChain {
  private readonly providers: string[];
  constructor(providers: string[]) {
    if (providers.length === 0) throw new Error('FallbackChain requires at least one provider');
    this.providers = [...providers];
  }

  order(): string[] {
    return [...this.providers];
  }
}

/**
 * Gateway — public surface that the LLM router delegates to
 * before contacting a provider. Order:
 *   1. compute request hash
 *   2. cache lookup (return on hit)
 *   3. forward to LlmRouter
 *   4. cache the response
 *   5. fall through the FallbackChain on provider failure
 */
export interface GatewayRequest extends CacheLookup {
  stream?: boolean;
  signal?: AbortSignal | undefined;
  baseUrl?: string;
  apiKey?: string;
}

/**
 * A completion returned by the gateway with its provider, model, token counts, cost, stop reason,
 * whether it was served from cache (cost is then zero) and latency.
 */
export interface GatewayResponse {
  content: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  /** Why generation stopped; a cache hit is always a complete answer (`end_turn`). */
  stopReason: LlmStopReason;
  cacheHit: boolean;
  latencyMs: number;
}

/** Provider, model, cache-hit flag and latency shared by the chunks of a streamed gateway response. */
export interface GatewayStreamChunk extends LlmStreamChunk {
  provider: string;
  model: string;
  cacheHit: boolean;
  latencyMs?: number;
}

/** Remaining tokens of a rate-limit bucket and when it refills. */
export interface RateLimitState {
  tokensRemaining: number;
  resetAt: number;
}

/** Aggregate rate-limit counters safe to expose to operators. */
export interface RateLimiterMetrics {
  activeBuckets: number;
  maxBuckets: number;
  totalRequests: number;
  deniedRequests: number;
  bucketEvictions: number;
}

/**
 * Token-bucket limiter per actor. The number of buckets is capped, evicting the least recently
 * updated, so unbounded actor ids cannot exhaust memory.
 */
export class RateLimiter {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private totalRequests = 0;
  private deniedRequests = 0;
  private bucketEvictions = 0;

  constructor(opts: { capacity: number; refillPerSecond: number; maxBuckets?: number }) {
    this.capacity = opts.capacity;
    this.refillPerSecond = opts.refillPerSecond;
    this.maxBuckets = Math.max(1, opts.maxBuckets ?? 10_000);
  }

  take(key: string, cost = 1): { allowed: boolean; state: RateLimitState } {
    this.totalRequests += 1;
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      this.evictOldestBucketIfFull();
      bucket = { tokens: this.capacity, updatedAt: now };
    }
    const elapsed = (now - bucket.updatedAt) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerSecond);
    bucket.updatedAt = now;
    if (bucket.tokens < cost) {
      this.deniedRequests += 1;
      this.buckets.set(key, bucket);
      return {
        allowed: false,
        state: {
          tokensRemaining: Math.floor(bucket.tokens),
          resetAt: now + Math.ceil((cost - bucket.tokens) / this.refillPerSecond) * 1000,
        },
      };
    }
    bucket.tokens -= cost;
    this.buckets.set(key, bucket);
    return {
      allowed: true,
      state: { tokensRemaining: Math.floor(bucket.tokens), resetAt: now },
    };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  size(): number {
    return this.buckets.size;
  }

  /** Return aggregate counters without exposing actor identifiers. */
  metrics(): RateLimiterMetrics {
    return {
      activeBuckets: this.buckets.size,
      maxBuckets: this.maxBuckets,
      totalRequests: this.totalRequests,
      deniedRequests: this.deniedRequests,
      bucketEvictions: this.bucketEvictions,
    };
  }

  private evictOldestBucketIfFull(): void {
    if (this.buckets.size < this.maxBuckets) return;
    let oldestKey: string | undefined;
    let oldestUpdatedAt = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of this.buckets) {
      if (bucket.updatedAt < oldestUpdatedAt) {
        oldestKey = key;
        oldestUpdatedAt = bucket.updatedAt;
      }
    }
    if (oldestKey !== undefined) {
      this.buckets.delete(oldestKey);
      this.bucketEvictions += 1;
    }
  }
}

/** Outcome of a breaker-guarded call; failures that say nothing about provider health are returned, not thrown. */
type GuardedOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Front door for model calls: applies the rate limit and response cache, routes to the provider
 * through {@link LlmRouter}, and reports cost and stop reason. Supports buffered and streamed
 * completions.
 */
export class Gateway {
  private readonly circuitBreakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly deps: {
      cache: ResponseCache;
      fallback: FallbackChain;
      rateLimiter: RateLimiter;
      router: Pick<LlmRouter, 'complete' | 'stream'>;
      circuitBreaker?: { failureThreshold?: number; cooldownMs?: number };
    },
  ) {}

  /** Return aggregate gateway metrics without exposing request content. */
  metrics(): { rateLimiter: RateLimiterMetrics; cacheEntries: number; cacheHits: number; cacheMisses: number } {
    const cacheMetrics = this.deps.cache.metrics();
    return {
      rateLimiter: this.deps.rateLimiter.metrics(),
      cacheEntries: this.deps.cache.size(),
      cacheHits: cacheMetrics.hits,
      cacheMisses: cacheMetrics.misses,
    };
  }

  async complete(request: GatewayRequest, opts: { actorId: string; scopeId?: string } = { actorId: 'unscoped' }): Promise<GatewayResponse> {
    this.takeRateLimit(opts.actorId);
    const cacheRequest = { ...request, scopeId: opts.scopeId ?? opts.actorId };
    const cacheHit = this.deps.cache.get(cacheRequest);
    if (cacheHit) {
      return {
        content: cacheHit.content,
        provider: cacheHit.provider,
        model: cacheHit.model,
        promptTokens: cacheHit.promptTokens,
        completionTokens: cacheHit.completionTokens,
        // Serving from the cache spends nothing; the stored cost is what the original call paid.
        costUsd: 0,
        stopReason: 'end_turn',
        cacheHit: true,
        latencyMs: 0,
      };
    }

    const started = Date.now();
    let lastError: unknown;
    for (const provider of this.providerOrder(request)) {
      try {
        const outcome = await this.guarded(provider, () => this.deps.router.complete(this.providerRequest(request, provider)));
        if (!outcome.ok) throw outcome.error;
        const result = outcome.value;
        // A truncated or paused answer is returned to the caller but never
        // replayed to later callers as if it were complete.
        if (isNormalStop(result.stopReason)) {
          this.deps.cache.set({
            ...request,
            provider,
            content: result.content,
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
            costUsd: result.costUsd,
          }, cacheRequest);
        }
        return { ...result, provider, latencyMs: Date.now() - started, cacheHit: false };
      } catch (err) {
        lastError = err;
        // The caller gave up, or the request itself was at fault: trying more providers would only waste spend.
        if (request.signal?.aborted || isRequestFault(err)) throw err;
      }
    }
    throw lastError ?? new Error('all providers in fallback chain failed');
  }

  /** Stream uncached provider output and persist the complete response on success. */
  async *stream(request: GatewayRequest, opts: { actorId: string; scopeId?: string } = { actorId: 'unscoped' }): AsyncIterable<GatewayStreamChunk> {
    this.takeRateLimit(opts.actorId);
    const cacheRequest = { ...request, scopeId: opts.scopeId ?? opts.actorId };
    const cached = this.deps.cache.get(cacheRequest);
    if (cached) {
      yield { text: cached.content, provider: cached.provider, model: cached.model, cacheHit: true, promptTokens: cached.promptTokens, completionTokens: cached.completionTokens, stopReason: 'end_turn', done: true, latencyMs: 0 };
      return;
    }

    const started = Date.now();
    let lastError: unknown;
    for (const provider of this.providerOrder(request)) {
      let content = '';
      let sawChunk = false;
      let final: LlmStreamChunk | undefined;
      try {
        // A provider is only eligible for fallback before its first emitted
        // chunk; after that point the response is already observable by the client.
        const iterator = this.deps.router.stream(this.providerRequest(request, provider))[Symbol.asyncIterator]();
        while (true) {
          const outcome = await this.guarded(provider, () => iterator.next());
          if (!outcome.ok) throw outcome.error;
          if (outcome.value.done) break;
          const chunk = outcome.value.value;
          if (chunk.text) {
            sawChunk = true;
            content += chunk.text;
          }
          yield { ...chunk, provider, model: request.model, cacheHit: false, latencyMs: Date.now() - started };
          if (chunk.done) {
            final = chunk;
            break;
          }
        }
        // Only a stream that reached its final chunk and ended normally is a
        // complete answer; anything else was already delivered but must not be replayed.
        if (final && (final.stopReason === undefined || isNormalStop(final.stopReason))) {
          const promptTokens = final.promptTokens ?? LlmRouter.estimateTokens(request.prompt);
          const completionTokens = final.completionTokens ?? LlmRouter.estimateTokens(content);
          const cacheRead = final.cacheReadTokens ?? 0;
          const cacheWrite = final.cacheWriteTokens ?? 0;
          this.deps.cache.set({
            ...request,
            provider,
            content,
            promptTokens,
            completionTokens,
            costUsd: computeCostUsd(request.model, {
              inputTokens: Math.max(0, promptTokens - cacheRead - cacheWrite),
              outputTokens: completionTokens,
              cacheReadInputTokens: cacheRead,
              cacheWriteInputTokens: cacheWrite,
            }) ?? 0,
          }, cacheRequest);
        }
        return;
      } catch (err) {
        lastError = err;
        if (sawChunk || request.signal?.aborted || isRequestFault(err)) throw err;
      }
    }
    throw lastError ?? new Error('all providers in fallback chain failed');
  }

  private takeRateLimit(actorId: string): void {
    if (this.deps.rateLimiter.take(actorId).allowed) return;
    const err: Error & { statusCode?: number } = new Error('rate limit exceeded');
    err.statusCode = 429;
    throw err;
  }

  /** The requested provider first, then the fallback chain without duplicates. */
  private providerOrder(request: GatewayRequest): string[] {
    return [request.provider, ...this.deps.fallback.order().filter((provider) => provider !== request.provider)];
  }

  /** Endpoint and credentials only apply to the provider the caller asked for. */
  private providerRequest(request: GatewayRequest, provider: string): LlmCompleteRequest {
    return {
      prompt: request.prompt,
      model: request.model,
      temperature: request.temperature,
      provider,
      signal: request.signal,
      ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
      ...(provider === request.provider && request.baseUrl ? { baseUrl: request.baseUrl } : {}),
      ...(provider === request.provider && request.apiKey ? { apiKey: request.apiKey } : {}),
    };
  }

  /**
   * Runs `operation` under the provider's circuit breaker. A client error or
   * refusal proves the provider is up, so it is returned instead of thrown
   * and does not count toward opening the circuit.
   */
  private async guarded<T>(provider: string, operation: () => Promise<T>): Promise<GuardedOutcome<T>> {
    let breaker = this.circuitBreakers.get(provider);
    if (!breaker) {
      breaker = new CircuitBreaker(
        `provider:${provider}`,
        this.deps.circuitBreaker?.failureThreshold,
        this.deps.circuitBreaker?.cooldownMs,
      );
      this.circuitBreakers.set(provider, breaker);
    }
    return breaker.execute<GuardedOutcome<T>>(async () => {
      try {
        return { ok: true, value: await operation() };
      } catch (error) {
        if (countsAgainstCircuit(error)) throw error;
        return { ok: false, error };
      }
    });
  }
}
