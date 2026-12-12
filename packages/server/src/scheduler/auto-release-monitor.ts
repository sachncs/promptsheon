import type { AppConfig } from '@promptsheon/shared';
import type { AutoReleaseReport } from '../application/auto-release-service.js';

/** How often the platform looks for proposals and canaries to take further, by default. */
export const AUTO_RELEASE_POLL_MS = 5 * 60 * 1000;

/** Collaborators of {@link AutoReleaseMonitor}. */
export interface AutoReleaseMonitorDeps {
  config: Pick<AppConfig, 'selfEvolve'>;
  autoRelease: { pass(): Promise<AutoReleaseReport> };
  logger: { error(data: Record<string, unknown>, message: string): void };
}

/**
 * Runs an auto-release pass periodically. Each organization's autonomy
 * decides what a pass may do, and the pass's database lease keeps replicas
 * from running two at once; within this process a poll already running is
 * never doubled. Does nothing while `selfEvolve.enabled` is off.
 */
export class AutoReleaseMonitor {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: AutoReleaseMonitorDeps) {}

  /** Polls every `periodMs` until {@link stop}. Calling it twice is harmless. */
  start(periodMs = AUTO_RELEASE_POLL_MS): void {
    if (this.interval) return;
    this.interval = setInterval(() => { void this.poll(); }, periodMs);
    this.interval.unref?.();
    void this.poll();
  }

  /** Stops polling and resolves once a pass in progress has finished. */
  async stop(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    await this.running;
  }

  /** Runs one pass unless one is running or self-evolve is off; never rejects. */
  poll(): Promise<void> {
    if (this.running || !this.deps.config.selfEvolve.enabled) return this.running ?? Promise.resolve();
    this.running = this.deps.autoRelease.pass()
      .then(() => undefined, (error: unknown) => { this.deps.logger.error({ err: error }, 'auto-release pass failed'); })
      .finally(() => { this.running = null; });
    return this.running;
  }
}
