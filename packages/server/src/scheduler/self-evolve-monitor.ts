import type { AppConfig, Capability, Release } from '@promptsheon/shared';
import type { SelfEvolveStartResult } from '../application/self-evolve-service.js';
import { computeManifestHashFromJson } from '../repos/manifest.js';

/** Live score the monitor watches: the auto-eval judge's 0..1 score per trace. */
const MONITORED_SCORE = 'judge_score';
/** Fewest scored traces before a mean is trusted; fewer is noise, not a regression. */
const MIN_SAMPLES = 5;
/** Window of traces the mean covers. */
const WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TARGET_ENVIRONMENT = 'prod';

/** Structured logger the monitor reports through. */
export interface SelfEvolveMonitorLogger {
  info(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

/** Collaborators of {@link SelfEvolveMonitor}. */
export interface SelfEvolveMonitorDeps {
  config: Pick<AppConfig, 'selfEvolve'>;
  capabilities: { listSelfEvolveEnabled(): Array<{ capability: Capability; organizationId: string }> };
  releases: { findActiveByCapabilityAndEnv(capabilityId: string, environment: string): Release[] };
  scores: { meanForManifest(organizationId: string, manifestHash: string, scoreName: string, sinceIso: string): { mean: number | null; count: number } };
  cycles: { start(capabilityId: string, organizationId: string, trigger: 'regression'): Promise<SelfEvolveStartResult> };
  logger: SelfEvolveMonitorLogger;
  /** Clock in epoch milliseconds; injectable for deterministic tests. */
  now?: () => number;
}

/**
 * Watches live judge scores of every self-evolving capability's active
 * release and starts a cycle when the mean over the last day drops below
 * the capability's minimum score.
 *
 * Reading stored scores is free, so polling never spends money; only a
 * detected regression starts a (budget-capped) cycle, and the service's
 * cooldown and revision limit still apply. Does nothing while
 * `selfEvolve.enabled` is off.
 */
export class SelfEvolveMonitor {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly now: () => number;

  constructor(private readonly deps: SelfEvolveMonitorDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Polls every `periodMs` until {@link stop}. Calling it twice is harmless. */
  start(periodMs = 60_000): void {
    if (this.interval) return;
    // poll() catches its own failures, so nothing it returns is left to reject.
    this.interval = setInterval(() => { void this.poll(); }, periodMs);
    this.interval.unref?.();
    void this.poll();
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  /** Checks every enabled capability once, one at a time. One failing capability never blocks the rest. */
  async poll(): Promise<void> {
    if (this.running || !this.deps.config.selfEvolve.enabled) return;
    this.running = true;
    try {
      const since = new Date(this.now() - WINDOW_MS).toISOString();
      for (const { capability, organizationId } of this.deps.capabilities.listSelfEvolveEnabled()) {
        try {
          await this.check(capability, organizationId, since);
        } catch (error) {
          this.deps.logger.error({ err: error, capabilityId: capability.id }, 'self-evolve regression check failed');
        }
      }
    } catch (error) {
      this.deps.logger.error({ err: error }, 'self-evolve monitor poll failed');
    } finally {
      this.running = false;
    }
  }

  private async check(capability: Capability, organizationId: string, since: string): Promise<void> {
    const environment = capability.selfEvolveTargetEnv.trim() || DEFAULT_TARGET_ENVIRONMENT;
    const releases = this.deps.releases.findActiveByCapabilityAndEnv(capability.id, environment);
    if (releases.length === 0) return;

    // Score every active manifest (both sides of a canary) and act on the worst.
    let worst: { mean: number; count: number } | null = null;
    for (const release of releases) {
      const { mean, count } = this.deps.scores.meanForManifest(organizationId, computeManifestHashFromJson(release.manifest), MONITORED_SCORE, since);
      if (mean === null || count < MIN_SAMPLES) continue;
      if (!worst || mean < worst.mean) worst = { mean, count };
    }
    if (!worst || worst.mean >= capability.selfEvolveMinScore) return;

    const result = await this.deps.cycles.start(capability.id, organizationId, 'regression');
    if (result.ok) {
      this.deps.logger.info(
        { capabilityId: capability.id, organizationId, liveScore: worst.mean, samples: worst.count, minScore: capability.selfEvolveMinScore, cycleId: result.cycle.id },
        'self-evolve cycle started on a score regression',
      );
    }
    // A refusal (cooldown, running cycle, revision limit, a precondition) is the guard working as intended.
  }
}
