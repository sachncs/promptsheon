import { randomUUID } from 'node:crypto';
import type { LlmProvider } from '@promptsheon/shared';
import { admitModelCall, costCapRefusalOf, promptUsageOfCompletion, type SpendGate, type SpendHold } from '../hardening/cost-caps.js';
import type { LlmRouter } from '../llm/router.js';
import { ProviderError, type ProviderErrorKind } from '../llm/provider-error.js';
import type { EvidenceRecorder } from '../observability/evidence-sink.js';
import { redactTelemetry } from '../observability/redaction.js';
import { CONNECTION_TEST_CAPABILITY, CONNECTION_TEST_FAILED_KIND, type LastModelCall } from '../repos/model-call-history.js';
import type { LlmSettingsService } from './llm-settings-service.js';

/**
 * The connection test's request: the one-message probe onboarding sends to
 * an Anthropic-compatible endpoint, `ping` with an output budget of 16
 * tokens. Reusing it keeps one shape for every probe of a provider, and its
 * recorded exchange answers the test in the browser suite.
 */
export const CONNECTION_TEST_PROMPT = 'ping';

/** Output budget of the connection test: a fraction of a cent on a priced model. */
export const CONNECTION_TEST_MAX_TOKENS = 16;

/** The install's model provider as the settings page shows it; never the key or where it is kept. */
export interface ProviderStatus {
  /** The provider model calls go to; null before one is configured. */
  provider: LlmProvider | null;
  /** The model calls go to when the caller names none; null before one is configured. */
  model: string | null;
  /** Whether a key for `provider` is stored in the vault. */
  keyStored: boolean;
  /** The custom provider's endpoint; null for other providers. */
  customBaseUrl: string | null;
  /** The caller's organization's newest recorded model call, or null when it has made none. */
  lastCall: LastModelCall | null;
}

/** What one connection test found. */
export interface ConnectionTestResult {
  outcome: 'succeeded' | 'failed';
  provider: LlmProvider;
  model: string;
  /** When the test ended, ISO 8601. */
  at: string;
  latencyMs: number;
  /** What the call was booked at in the cost ledger; 0 when it never reached the provider. */
  costUsd: number;
  /** Whether the request reached the provider; false when the cost caps refused it or no key is configured. */
  reachedProvider: boolean;
  /** Why the test failed, in words, credentials removed; null for a success. */
  message: string | null;
  /** The kind of provider failure, or `cost_cap` for a refusal by the cost caps; null for a success. */
  errorKind: ProviderErrorKind | 'cost_cap' | null;
}

/** Raised when there is no provider or model to test. */
export class ProviderNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderNotConfiguredError';
  }
}

/** Collaborators of {@link ProviderStatusService}. */
export interface ProviderStatusDeps {
  settings: Pick<LlmSettingsService, 'provider' | 'model' | 'effectiveProvider' | 'effectiveModel' | 'hasCredentials' | 'customBaseUrl'>;
  router: Pick<LlmRouter, 'completeWithEstimateFlag'>;
  /** The process-wide spend gate, so the test is capped and booked like every other model call. */
  spend: SpendGate;
  history: { lastCallInOrg(organizationId: string): LastModelCall | null };
  evidence: Pick<EvidenceRecorder, 'record' | 'flush'>;
  now?: () => number;
}

/**
 * Says which model provider the install calls and how its newest call went,
 * and tests the connection with one minimal call through the router and the
 * spend gate, booked in the cost ledger under {@link CONNECTION_TEST_CAPABILITY}.
 * A failed test is recorded as `error.observed` evidence so the status shows it.
 */
export class ProviderStatusService {
  private readonly now: () => number;

  constructor(private readonly deps: ProviderStatusDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The provider, model and newest model call of `organizationId`. */
  async status(organizationId: string): Promise<ProviderStatus> {
    const { provider, model } = await this.configured();
    const customBaseUrl = provider === 'custom' ? await this.deps.settings.customBaseUrl() : undefined;
    return {
      provider: provider ?? null,
      model: model ?? null,
      keyStored: await this.deps.settings.hasCredentials(provider),
      customBaseUrl: customBaseUrl ?? null,
      lastCall: this.deps.history.lastCallInOrg(organizationId),
    };
  }

  /**
   * Makes one call of {@link CONNECTION_TEST_PROMPT} to the configured provider
   * and model, billed to `organizationId`. A provider failure or a refusal by
   * the cost caps is a failed result, not an error.
   *
   * @throws ProviderNotConfiguredError when no provider or model is configured.
   */
  async testConnection(organizationId: string, signal?: AbortSignal): Promise<ConnectionTestResult> {
    const { provider, model } = await this.configured();
    if (!provider || !model) throw new ProviderNotConfiguredError('no model provider is configured; connect one first');
    const started = this.now();
    const ended = (fields: Pick<ConnectionTestResult, 'outcome' | 'costUsd' | 'reachedProvider' | 'message' | 'errorKind'>): ConnectionTestResult => ({
      provider,
      model,
      at: new Date(this.now()).toISOString(),
      latencyMs: this.now() - started,
      ...fields,
    });

    let hold: SpendHold;
    try {
      hold = admitModelCall(this.deps.spend, { orgId: organizationId, capabilityId: CONNECTION_TEST_CAPABILITY }, {
        modelId: model,
        promptChars: CONNECTION_TEST_PROMPT.length,
        maxOutputTokens: CONNECTION_TEST_MAX_TOKENS,
      });
    } catch (error) {
      const refusal = costCapRefusalOf(error);
      if (!refusal) throw error;
      return ended({ outcome: 'failed', costUsd: 0, reachedProvider: false, message: refusal.message, errorKind: 'cost_cap' });
    }

    try {
      const result = await this.deps.router.completeWithEstimateFlag({
        provider,
        model,
        prompt: CONNECTION_TEST_PROMPT,
        maxTokens: CONNECTION_TEST_MAX_TOKENS,
        temperature: 0,
        signal,
      });
      hold.settle(result.costUsd, result.usageEstimated ? undefined : promptUsageOfCompletion(result), result.usageEstimated ? result.costUsd : 0);
      await this.deps.evidence.flush();
      return ended({ outcome: 'succeeded', costUsd: result.costUsd, reachedProvider: true, message: null, errorKind: null });
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        hold.settle(0);
        throw error;
      }
      const costUsd = error.billed?.costUsd ?? 0;
      hold.settle(costUsd);
      // A provider may quote the request back; nothing that looks like a credential leaves here.
      const message = String(redactTelemetry(error.message));
      // A missing key is found before any request is sent.
      const reachedProvider = error.kind !== 'configuration';
      this.deps.evidence.record({
        eventType: 'error.observed',
        organizationId,
        correlationId: randomUUID(),
        payload: { kind: CONNECTION_TEST_FAILED_KIND, provider, model, errorKind: error.kind, statusCode: error.statusCode ?? null, reachedProvider, message },
      });
      await this.deps.evidence.flush();
      return ended({ outcome: 'failed', costUsd, reachedProvider, message, errorKind: error.kind });
    }
  }

  /** The stored provider and model, else those of the running configuration (the environment's). */
  private async configured(): Promise<{ provider: LlmProvider | undefined; model: string | undefined }> {
    const stored = await this.deps.settings.provider();
    if (stored) return { provider: stored, model: await this.deps.settings.model() };
    const model = this.deps.settings.effectiveModel();
    return { provider: model ? this.deps.settings.effectiveProvider() : undefined, model };
  }
}
