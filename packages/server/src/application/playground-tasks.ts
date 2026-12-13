import { z } from 'zod';
import { LlmProviderSchema } from '@promptsheon/shared';
import type { Gateway, GatewayCallOptions, GatewayRequest, GatewayResponse } from '../llm/gateway.js';
import { CALLER_KEY_MISSING } from '../llm/router.js';
import { costCapRefusalOf } from '../hardening/cost-caps.js';
import { statusCodeOf } from '../routes/validate.js';
import type { ModelTaskFailure, ModelTaskRunner } from './model-task-service.js';

const PromptSchema = z.string().min(1).max(64_000);
const TemperatureSchema = z.coerce.number().min(0).max(2).default(0.7);

/** What a playground request is sent to: a provider and model, or a custom endpoint with its own key. */
const TargetSchema = z.object({
  model: z.string().min(1).max(120),
  provider: LlmProviderSchema,
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).optional(),
});

/**
 * Whether a target that names its own endpoint names its own key too. The
 * gateway never sends the server's key to a caller's endpoint and refuses
 * the call; the request is refused here instead, before a task is queued.
 */
function callerEndpointHasKey(target: { baseUrl?: string | undefined; apiKey?: string | undefined }): boolean {
  return target.baseUrl === undefined || target.apiKey !== undefined;
}

/** The issue a target with a caller `baseUrl` and no caller `apiKey` fails validation with. */
const CALLER_KEY_ISSUE = { message: CALLER_KEY_MISSING, path: ['apiKey'] };

/** A playground completion request: one prompt at one temperature. */
export const PlaygroundCompleteRequestSchema = TargetSchema.extend({
  prompt: PromptSchema,
  temperature: TemperatureSchema,
}).refine(callerEndpointHasKey, CALLER_KEY_ISSUE);

/** A playground sweep request: a base target and up to ten prompt or temperature variants of it. */
export const PlaygroundSweepRequestSchema = z.object({
  base: TargetSchema.extend({ prompt: PromptSchema }).refine(callerEndpointHasKey, CALLER_KEY_ISSUE),
  variants: z.array(z.object({ prompt: PromptSchema, temperature: TemperatureSchema })).min(1).max(10),
});

/** A validated playground completion request. */
export type PlaygroundCompleteRequest = z.infer<typeof PlaygroundCompleteRequestSchema>;
/** A validated playground sweep request. */
export type PlaygroundSweepRequest = z.infer<typeof PlaygroundSweepRequestSchema>;

/**
 * Keeps a caller's API key encrypted while it sits in a job's stored input,
 * so a job run again after a restart can still call the caller's endpoint.
 */
export interface SecretSealer {
  seal(value: string): string;
  /** @throws Error when `sealed` cannot be read back. */
  unseal(sealed: string): string;
}

/**
 * A target as a job stores it: the caller's API key sealed, never in plain
 * text. An endpoint whose URL carries a query or fragment (where a provider
 * may take a key, as `?api-key=`) is sealed whole as `sealedBaseUrl`, and
 * `baseUrl` keeps only its origin and path, to show it.
 */
const StoredTargetSchema = z.strictObject({
  model: z.string(),
  provider: LlmProviderSchema,
  baseUrl: z.string().optional(),
  sealedBaseUrl: z.string().optional(),
  sealedApiKey: z.string().optional(),
});

/** Who a playground call runs as, kept with the job so a run after a restart keeps the caller's rate limit and cache. */
const StoredActorSchema = z.string().min(1);

const StoredCompleteSchema = z.strictObject({
  actorId: StoredActorSchema,
  target: StoredTargetSchema,
  prompt: z.string(),
  temperature: z.number(),
});

const StoredSweepSchema = z.strictObject({
  actorId: StoredActorSchema,
  target: StoredTargetSchema,
  variants: z.array(z.strictObject({ prompt: z.string(), temperature: z.number() })),
});

type StoredTarget = z.infer<typeof StoredTargetSchema>;

/** Ledger capability playground spend is booked under. */
export const PLAYGROUND_CAPABILITY = 'playground';

/**
 * How a job stores the caller's endpoint `baseUrl`: as given when it is only
 * an origin and path; otherwise its origin and path in plain text and the
 * whole URL sealed, since anything past the path (a query, a fragment, user
 * info) may carry a secret.
 */
function storedEndpointOf(baseUrl: string, sealer: SecretSealer): Pick<StoredTarget, 'baseUrl' | 'sealedBaseUrl'> {
  const url = new URL(baseUrl);
  const plain = `${url.origin}${url.pathname}`;
  return url.href === plain ? { baseUrl } : { baseUrl: plain, sealedBaseUrl: sealer.seal(baseUrl) };
}

function storedTargetOf(target: z.infer<typeof TargetSchema>, sealer: SecretSealer): StoredTarget {
  return {
    model: target.model,
    provider: target.provider,
    ...(target.baseUrl === undefined ? {} : storedEndpointOf(target.baseUrl, sealer)),
    ...(target.apiKey === undefined ? {} : { sealedApiKey: sealer.seal(target.apiKey) }),
  };
}

/** The input a playground completion job stores for `actorId`, its API key and any query-bearing endpoint URL sealed. */
export function storedCompleteInput(request: PlaygroundCompleteRequest, actorId: string, sealer: SecretSealer): z.infer<typeof StoredCompleteSchema> {
  return { actorId, target: storedTargetOf(request, sealer), prompt: request.prompt, temperature: request.temperature };
}

/** The input a playground sweep job stores for `actorId`, its API key and any query-bearing endpoint URL sealed. */
export function storedSweepInput(request: PlaygroundSweepRequest, actorId: string, sealer: SecretSealer): z.infer<typeof StoredSweepSchema> {
  return { actorId, target: storedTargetOf(request.base, sealer), variants: request.variants };
}

/** What a playground task needs: the gateway every call goes through, and the sealer of callers' keys. */
export interface PlaygroundTaskDeps {
  gateway: Pick<Gateway, 'complete'>;
  sealer: SecretSealer;
}

/** Error code of a run whose stored endpoint key or URL could not be read back. */
export const PLAYGROUND_KEY_UNAVAILABLE = 'PLAYGROUND_KEY_UNAVAILABLE';

/**
 * The caller's sealed endpoint key or URL could not be read back: the vault
 * key that sealed it was retired or is unavailable. Running again with the key is the
 * only way on, so this is answered as a conflict rather than a provider error.
 */
export class PlaygroundKeyUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The stored endpoint key can no longer be read; run again with the key.', options);
    this.name = 'PlaygroundKeyUnavailableError';
  }
}

/** Status a run whose stored key cannot be read is answered with: the request conflicts with the vault's current keys. */
const KEY_UNAVAILABLE_STATUS = 409;

/**
 * The caller's key or endpoint URL, read back from `sealed`.
 *
 * @throws PlaygroundKeyUnavailableError when it cannot be.
 */
function unsealTargetSecret(sealed: string, sealer: SecretSealer): string {
  try {
    return sealer.unseal(sealed);
  } catch (error) {
    throw new PlaygroundKeyUnavailableError({ cause: error });
  }
}

/**
 * The gateway request for a stored target, cancelled by `signal`, before its
 * prompt and temperature are set: the caller's key, and its full endpoint URL
 * when that was sealed, unsealed once per run.
 *
 * @throws PlaygroundKeyUnavailableError when the target's sealed key or URL cannot be read back.
 */
function targetRequestOf(target: StoredTarget, sealer: SecretSealer, signal: AbortSignal): Omit<GatewayRequest, 'prompt' | 'temperature'> {
  const baseUrl = target.sealedBaseUrl === undefined ? target.baseUrl : unsealTargetSecret(target.sealedBaseUrl, sealer);
  return {
    model: target.model,
    provider: target.provider,
    signal,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(target.sealedApiKey === undefined ? {} : { apiKey: unsealTargetSecret(target.sealedApiKey, sealer) }),
  };
}

/** Rate-limit actor, cache namespace and billing target of a playground call. */
function callOptionsOf(organizationId: string, actorId: string): GatewayCallOptions {
  return { actorId, scopeId: `${organizationId}:${actorId}`, organizationId, capabilityId: PLAYGROUND_CAPABILITY };
}

/** Status of a provider failure that carries none of its own. */
const PROVIDER_FAILURE_STATUS = 502;

/**
 * The failure a playground call is answered with: a stored key that can no
 * longer be read (409 `PLAYGROUND_KEY_UNAVAILABLE`), a cost-cap refusal
 * (402), a provider rate limit (429 `RATE_LIMITED`), or any other provider
 * failure (`PROVIDER_ERROR`, with the provider's status or 502). The
 * provider's own message is not passed on.
 */
export function playgroundFailureOf(error: unknown): ModelTaskFailure {
  if (error instanceof PlaygroundKeyUnavailableError) return { status: KEY_UNAVAILABLE_STATUS, code: PLAYGROUND_KEY_UNAVAILABLE, message: error.message };
  const refusal = costCapRefusalOf(error);
  if (refusal) return { status: refusal.statusCode, code: refusal.code, message: refusal.message };
  const status = statusCodeOf(error, PROVIDER_FAILURE_STATUS);
  return status === 429
    ? { status, code: 'RATE_LIMITED', message: 'The provider rate limit was reached.' }
    : { status, code: 'PROVIDER_ERROR', message: 'The provider request failed.' };
}

/** Runs playground completions: the gateway's answer to one prompt, its spend booked by the gateway's spend gate. */
export function playgroundCompleteTask(deps: PlaygroundTaskDeps): ModelTaskRunner {
  return {
    run: async (organizationId, input, { signal, onSpent }) => {
      const stored = StoredCompleteSchema.parse(input);
      const request = { ...targetRequestOf(stored.target, deps.sealer, signal), prompt: stored.prompt, temperature: stored.temperature };
      const result = await deps.gateway.complete(request, callOptionsOf(organizationId, stored.actorId));
      onSpent(result.costUsd);
      return result;
    },
    failureOf: playgroundFailureOf,
  };
}

/** One variant of a sweep as it ended: its answer, or why it has none. */
export interface PlaygroundSweepVariantResult {
  variant: { prompt: string; temperature: number };
  status: 'fulfilled' | 'rejected';
  value?: GatewayResponse;
  error?: string;
}

/**
 * Runs playground sweeps: every variant at once through the gateway, each
 * reported as it ends. A variant that fails is answered with why, the rest
 * still count; a sweep stopped part way (a cancel, a shutdown) throws rather
 * than return the variants the stop failed.
 */
export function playgroundSweepTask(deps: PlaygroundTaskDeps): ModelTaskRunner {
  return {
    run: async (organizationId, input, { signal, onSpent }) => {
      const stored = StoredSweepSchema.parse(input);
      const options = callOptionsOf(organizationId, stored.actorId);
      // Unsealed before any variant, so a key that cannot be read fails the sweep instead of counting as model calls.
      const target = targetRequestOf(stored.target, deps.sealer, signal);
      const variants = await Promise.all(stored.variants.map(async (variant): Promise<PlaygroundSweepVariantResult> => {
        try {
          const value = await deps.gateway.complete({ ...target, prompt: variant.prompt, temperature: variant.temperature }, options);
          onSpent(value.costUsd);
          return { variant, status: 'fulfilled', value };
        } catch (error) {
          // A refused variant made no model call; a failed one did, and the gateway booked what it was billed.
          if (!costCapRefusalOf(error)) onSpent(0);
          return { variant, status: 'rejected', error: variantError(error) };
        }
      }));
      signal.throwIfAborted();
      return { base: { model: stored.target.model, provider: stored.target.provider }, variants };
    },
    failureOf: playgroundFailureOf,
  };
}

/** Message for a failed sweep variant; a cost-cap refusal says so rather than blaming the provider. */
function variantError(reason: unknown): string {
  return costCapRefusalOf(reason)?.message ?? 'The provider request failed.';
}
