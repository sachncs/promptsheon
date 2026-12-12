import type { AppConfig, Capability } from '@promptsheon/shared';
import type { ObservationReport } from '../application/observer-service.js';

/** How often the observer looks for capabilities to observe, by default. */
export const OBSERVER_POLL_MS = 15 * 60 * 1000;

/** Collaborators of {@link ObserverMonitor}. */
export interface ObserverMonitorDeps {
  config: Pick<AppConfig, 'selfEvolve'>;
  capabilities: { listSelfEvolveEnabled(): Array<{ capability: Capability; organizationId: string }> };
  observer: { observe(organizationId: string, capabilityId: string): Promise<ObservationReport> };
  logger: { info(data: Record<string, unknown>, message: string): void; error(data: Record<string, unknown>, message: string): void };
}

/**
 * Runs the observer periodically over every capability that opted into
 * self-evolve, in every organization. The observer itself decides whether
 * a capability is due (its minimum interval), has enough new failures, and
 * is allowed by its organization's autonomy, so a poll that finds nothing
 * to do spends nothing. Capabilities are observed one at a time, so the
 * monitor never runs more than one observer agent at once. Does nothing
 * while `selfEvolve.enabled` is off.
 */
export class ObserverMonitor {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: ObserverMonitorDeps) {}

  /** Polls every `periodMs` until {@link stop}. Calling it twice is harmless. */
  start(periodMs = OBSERVER_POLL_MS): void {
    if (this.interval) return;
    this.interval = setInterval(() => { void this.poll(); }, periodMs);
    this.interval.unref?.();
    void this.poll();
  }

  /** Stops polling and resolves once a poll in progress has finished. */
  async stop(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    await this.running;
  }

  /** Observes every enabled capability once; a poll already running is not doubled. One failing capability never blocks the rest. */
  poll(): Promise<void> {
    if (this.running || !this.deps.config.selfEvolve.enabled) return this.running ?? Promise.resolve();
    this.running = this.observeAll().finally(() => { this.running = null; });
    return this.running;
  }

  private async observeAll(): Promise<void> {
    let targets: Array<{ capability: Capability; organizationId: string }>;
    try {
      targets = this.deps.capabilities.listSelfEvolveEnabled();
    } catch (error) {
      this.deps.logger.error({ err: error }, 'observer poll failed');
      return;
    }
    for (const { capability, organizationId } of targets) {
      try {
        const report = await this.deps.observer.observe(organizationId, capability.id);
        if (report.status === 'observed' || report.status === 'failed') {
          this.deps.logger.info({ organizationId, capabilityId: capability.id, status: report.status, modes: report.modes.length, costUsd: report.costUsd }, 'observer observed a capability');
        }
      } catch (error) {
        this.deps.logger.error({ err: error, organizationId, capabilityId: capability.id }, 'observer could not observe a capability');
      }
    }
  }
}
