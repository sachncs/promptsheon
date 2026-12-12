import { computeCostUsd, isPriced, unpricedModelMessage } from '../llm/pricing.js';

/** Spend caps and the ledger that backs them. */
export interface CostLimitConfig {
  /** Per-call USD cap. Hard reject (throw) if estimated cost > this. */
  perInvocationUsd: number;
  /** Org-level daily cap. */
  orgDailyUsd: number;
  /** Capability-level daily cap. */
  capabilityDailyUsd: number;
  /** Where spend is recorded; use a persistent ledger so caps survive restarts. */
  ledger: CostLedger;
}

/**
 * Prompt tokens of one booked call, split by how the prompt cache served them.
 * `promptTokens` counts every input token, cached or not.
 */
export interface PromptTokenUsage {
  promptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** The prompt-token split of a Strands usage report, whose `inputTokens` excludes cached tokens. */
export function promptUsageOfStrands(usage: { inputTokens: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number }): PromptTokenUsage {
  const cacheReadTokens = usage.cacheReadInputTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteInputTokens ?? 0;
  return { promptTokens: usage.inputTokens + cacheReadTokens + cacheWriteTokens, cacheReadTokens, cacheWriteTokens };
}

/** The prompt-token split of a router completion, whose `promptTokens` already includes cached tokens. */
export function promptUsageOfCompletion(completion: { promptTokens: number; cacheReadTokens?: number | undefined; cacheWriteTokens?: number | undefined }): PromptTokenUsage {
  return { promptTokens: completion.promptTokens, cacheReadTokens: completion.cacheReadTokens ?? 0, cacheWriteTokens: completion.cacheWriteTokens ?? 0 };
}

/**
 * Where a booked amount comes from. `reported` is priced from usage the
 * provider reported, or is a cost it billed. `estimated` is the reservation of
 * a call a cancel or time limit cut off: the provider reports no usage for it
 * yet may bill the work it did, so its worst-case estimate is booked, an upper
 * bound on what it can have cost. A gateway call whose provider answered
 * without usage is also `estimated`, priced from character-count token
 * estimates, which are approximate rather than an upper bound.
 */
export type SpendBasis = 'reported' | 'estimated';

/** Rolling 24-hour spend record consulted by {@link checkCostCap}. */
export interface CostLedger {
  /**
   * Books a call's spend; `prompt` is its token split when the provider
   * reported usage, and `basis` is `reported` unless given. Estimated spend
   * counts against the caps like any other.
   */
  record(orgId: string, capabilityId: string, costUsd: number, prompt?: PromptTokenUsage, basis?: SpendBasis): void;
  todayUsed(orgId: string, capabilityId?: string): number;
}

/** Organization, capability, estimated cost and cap configuration for one {@link checkCostCap} call. */
export interface CostCheckInput {
  orgId: string;
  capabilityId: string;
  estimatedCostUsd: number;
  config: CostLimitConfig;
}

/** Whether a call is allowed and, when it is not, which cap refused it. */
export interface CostCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Check whether a proposed LLM call is allowed under the configured caps.
 * Returns allowed=false with a reason when blocked.
 */
export function checkCostCap(input: CostCheckInput): CostCheckResult {
  const { orgId, capabilityId, estimatedCostUsd, config } = input;
  // Every comparison below is false for NaN, which would silently allow the call.
  if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) {
    return { allowed: false, reason: 'cost estimate is not a finite non-negative number' };
  }
  if (estimatedCostUsd > config.perInvocationUsd) {
    return { allowed: false, reason: `per-invocation $${config.perInvocationUsd} exceeded` };
  }
  if (config.ledger.todayUsed(orgId) + estimatedCostUsd > config.orgDailyUsd) {
    return { allowed: false, reason: `org-daily $${config.orgDailyUsd} exceeded` };
  }
  if (config.ledger.todayUsed(orgId, capabilityId) + estimatedCostUsd > config.capabilityDailyUsd) {
    return { allowed: false, reason: `capability-daily $${config.capabilityDailyUsd} exceeded` };
  }
  return { allowed: true };
}

/** Record cost after an invocation in the configured ledger; `basis` is `reported` unless given. */
export function recordCost(orgId: string, capabilityId: string, costUsd: number, config: CostLimitConfig, prompt?: PromptTokenUsage, basis?: SpendBasis): void {
  config.ledger.record(orgId, capabilityId, costUsd, prompt, basis);
}

/** Rough characters-per-token ratio used only to estimate a call's cost before it is made. */
const CHARS_PER_TOKEN = 4;

/**
 * Worst-case cost of one model call before it is made: a quarter token per
 * prompt character plus the whole output budget. A model without a price
 * counts as free; callers that must refuse unpriced models check that first.
 */
export function estimateCallCostUsd(modelId: string, promptChars: number, maxOutputTokens: number): number {
  return computeCostUsd(modelId, { inputTokens: promptChars / CHARS_PER_TOKEN, outputTokens: maxOutputTokens }) ?? 0;
}

/** Organization and capability that one model call is billed to. */
export interface SpendScope {
  orgId: string;
  capabilityId: string;
}

/**
 * Headroom held by a {@link SpendGate} for calls whose cost is not known yet.
 * Settle it exactly once with what the calls actually cost.
 */
export interface SpendHold {
  /** USD currently held against the daily caps. */
  heldUsd(): number;
  /** Holds `additionalUsd` more, or returns why the caps have no room for it. */
  extend(additionalUsd: number): string | undefined;
  /**
   * Frees the held headroom and books `actualUsd` in the ledger, with the
   * call's prompt-token split when usage was reported; later calls are ignored.
   * `estimatedUsd` (0 unless given, at most `actualUsd`) is the share of
   * `actualUsd` that is a cut-off call's reservation rather than reported
   * spend; it is booked as a separate `estimated` entry.
   */
  settle(actualUsd: number, prompt?: PromptTokenUsage, estimatedUsd?: number): void;
}

/** Outcome of {@link SpendGate.reserve}. */
export type SpendReservation = { ok: true; hold: SpendHold } | { ok: false; reason: string };

/**
 * Admits model calls against the configured caps and books their spend.
 *
 * The ledger only learns of spend after a call returns, so every admitted
 * estimate is held until the call settles; parallel calls therefore cannot
 * all pass against the same headroom. Build one gate per process and share it
 * by every model-call path, since two gates would not see each other's holds.
 */
export class SpendGate {
  /** Estimated spend of calls in flight, by organization. */
  private readonly reservedUsd = new Map<string, number>();

  /**
   * @param options.allowUnpricedModels admit models without a verified price,
   *   counting their spend as zero; off by default because such spend cannot be capped.
   * @param options.observer told of every call {@link admitModelCall} refuses or settles.
   * @param options.onAdmitted called once for every call admitted, before it is
   *   made, so a request can tell whether it has spent money (see `SpendAdmissionScopes`).
   */
  constructor(
    readonly config: CostLimitConfig,
    readonly options: { allowUnpricedModels?: boolean; observer?: ModelCallObserver; onAdmitted?: () => void } = {},
  ) {}

  /** Holds `estimateUsd` for `scope`, or returns which cap refused it. */
  reserve(scope: SpendScope, estimateUsd: number): SpendReservation {
    const verdict = this.checkHeadroom(scope, estimateUsd);
    if (!verdict.allowed) return { ok: false, reason: verdict.reason ?? 'cost cap exceeded' };
    this.adjust(scope.orgId, estimateUsd);
    this.options.onAdmitted?.();
    let held = estimateUsd;
    let settled = false;
    return {
      ok: true,
      hold: {
        heldUsd: () => held,
        extend: (additionalUsd) => {
          if (settled) return 'spend already settled';
          const extension = this.checkHeadroom(scope, additionalUsd);
          if (!extension.allowed) return extension.reason ?? 'cost cap exceeded';
          this.adjust(scope.orgId, additionalUsd);
          held += additionalUsd;
          return undefined;
        },
        settle: (actualUsd, prompt, estimatedUsd = 0) => {
          if (settled) return;
          settled = true;
          this.adjust(scope.orgId, -held);
          const estimated = estimatedUsd > 0 ? Math.min(estimatedUsd, actualUsd) : 0;
          const reported = actualUsd - estimated;
          if (reported > 0) recordCost(scope.orgId, scope.capabilityId, reported, this.config, prompt);
          if (estimated > 0) recordCost(scope.orgId, scope.capabilityId, estimated, this.config, undefined, 'estimated');
        },
      },
    };
  }

  /**
   * Checks the per-call cap against the estimate alone and the daily caps
   * against the estimate plus every in-flight hold of the organization
   * (conservative for the per-capability cap, which shares the hold).
   */
  private checkHeadroom(scope: SpendScope, estimatedCostUsd: number): CostCheckResult {
    const perCall = checkCostCap({ ...scope, estimatedCostUsd, config: this.config });
    if (!perCall.allowed) return perCall;
    const inFlightUsd = this.reservedUsd.get(scope.orgId) ?? 0;
    return checkCostCap({
      ...scope,
      estimatedCostUsd: estimatedCostUsd + inFlightUsd,
      config: { ...this.config, perInvocationUsd: Number.POSITIVE_INFINITY },
    });
  }

  private adjust(orgId: string, deltaUsd: number): void {
    if (deltaUsd === 0) return;
    const remaining = (this.reservedUsd.get(orgId) ?? 0) + deltaUsd;
    if (remaining > 0) this.reservedUsd.set(orgId, remaining);
    else this.reservedUsd.delete(orgId);
  }
}

/** Raised when a cost cap, or missing spend accounting, refuses a model call before it is made. */
export class CostCapExceededError extends Error {
  /** Error code routes return in `{ error: { code, message } }`. */
  readonly code = 'COST_CAP_EXCEEDED';
  /** HTTP status routes answer with: the caller must pay (raise a cap) before retrying. */
  readonly statusCode = 402;

  constructor(readonly reason: string) {
    super(`model call refused by the cost caps: ${reason}`);
    this.name = 'CostCapExceededError';
  }
}

/**
 * The cost-cap refusal behind `error`, found by walking its `cause` chain:
 * agent frameworks wrap errors thrown by a model, and callers must still
 * tell a refusal (pay first) from a provider failure (try later).
 */
export function costCapRefusalOf(error: unknown): CostCapExceededError | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    if (current instanceof CostCapExceededError) return current;
    seen.add(current);
  }
  return undefined;
}

/** A model call about to be made, described as the spend gate prices it. */
export interface ModelCallEstimate {
  modelId: string;
  /** Characters of prompt the call sends, system prompt included. */
  promptChars: number;
  /** Output budget of the call, reasoning included. */
  maxOutputTokens: number;
  /** 1 for the first attempt; a later number marks a fallback after an earlier attempt failed. */
  attempt?: number;
}

/** Billing target of a call; `orgId` is absent when the caller has no organization. */
export interface CallScope {
  orgId: string | undefined;
  capabilityId: string;
}

/**
 * Admits one model call and returns the hold to settle with its actual cost.
 *
 * Fails closed: a call is refused when no gate is configured, when there is
 * no organization to bill, when its model has no verified price (unless the
 * gate allows unpriced models), or when its worst-case estimate does not fit
 * under the caps.
 *
 * @throws CostCapExceededError when the call is refused.
 */
export function admitModelCall(gate: SpendGate | undefined, scope: CallScope, call: ModelCallEstimate): SpendHold {
  if (!gate) throw new CostCapExceededError('no spend gate is configured for billable model calls');
  const observer = gate.options.observer;
  const refuse = (reason: string): never => {
    observer?.observe({ scope, modelId: call.modelId, attempt: call.attempt ?? 1, outcome: 'refused', usageReported: false, costUsd: 0, latencyMs: 0, reason });
    throw new CostCapExceededError(reason);
  };
  if (scope.orgId === undefined) return refuse('no organization to bill the model call to');
  if (!gate.options.allowUnpricedModels && !isPriced(call.modelId)) return refuse(unpricedModelMessage(call.modelId));
  const estimateUsd = estimateCallCostUsd(call.modelId, call.promptChars, call.maxOutputTokens);
  const reservation = gate.reserve({ orgId: scope.orgId, capabilityId: scope.capabilityId }, estimateUsd);
  if (!reservation.ok) return refuse(reservation.reason);
  if (!observer) return reservation.hold;
  const { hold } = reservation;
  const startedAt = Date.now();
  let observed = false;
  return {
    heldUsd: () => hold.heldUsd(),
    extend: (additionalUsd) => hold.extend(additionalUsd),
    settle: (actualUsd, prompt, estimatedUsd) => {
      hold.settle(actualUsd, prompt, estimatedUsd);
      if (observed) return;
      observed = true;
      observer.observe({
        scope,
        modelId: call.modelId,
        attempt: call.attempt ?? 1,
        outcome: 'settled',
        // Without a usage report the cost is an estimate, or zero when the call failed before the provider answered.
        usageReported: prompt !== undefined,
        costUsd: actualUsd,
        latencyMs: Date.now() - startedAt,
        ...(prompt ? { prompt } : {}),
      });
    },
  };
}

/** One model call as {@link admitModelCall} saw it end. */
export interface ObservedModelCall {
  scope: CallScope;
  modelId: string;
  /** 1 for the first attempt; a later number is a fallback after an earlier attempt failed. */
  attempt: number;
  /** `refused` calls never reached the provider; `settled` calls did, and were booked. */
  outcome: 'settled' | 'refused';
  /** Whether the provider reported the call's usage; when not, `costUsd` is an estimate or zero. */
  usageReported: boolean;
  costUsd: number;
  latencyMs: number;
  /** Prompt-token split, when the provider reported usage. */
  prompt?: PromptTokenUsage;
  /** Why the call was refused. */
  reason?: string;
}

/**
 * Told of every model call admitted through {@link admitModelCall}, so no
 * call outside an execution goes unrecorded. Must not throw.
 */
export interface ModelCallObserver {
  observe(call: ObservedModelCall): void;
}
