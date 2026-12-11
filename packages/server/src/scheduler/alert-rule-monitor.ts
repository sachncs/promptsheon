import type { AlertEvaluator } from '../application/alert-evaluator.js';

/** How often enabled alert rules are evaluated, in milliseconds. */
export const ALERT_RULE_POLL_MS = 60_000;

/** Minimal structured logger the monitor reports through. */
export interface AlertRuleMonitorLogger {
  warn(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

/** Periodically evaluates every enabled alert rule and stops cleanly during shutdown. */
export class AlertRuleMonitor {
  private interval: ReturnType<typeof setInterval> | null = null;
  private failures = 0;

  constructor(
    private readonly evaluator: Pick<AlertEvaluator, 'evaluate'>,
    private readonly logger: AlertRuleMonitorLogger,
  ) {}

  /** Evaluates now and then every `periodMs`; a second call does nothing. */
  start(periodMs = ALERT_RULE_POLL_MS): void {
    if (this.interval) return;
    this.interval = setInterval(() => this.poll(), periodMs);
    this.interval.unref();
    this.poll();
  }

  /** Rule evaluations and whole passes that have failed since the server started. */
  failedEvaluations(): number {
    return this.failures;
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  /** Runs one pass; a failure is logged and the next pass runs as scheduled. */
  poll(): void {
    try {
      const result = this.evaluator.evaluate();
      this.failures += result.failed;
      for (const alert of result.fired) this.logger.warn({ alertId: alert.id, ruleId: alert.ruleId, severity: alert.severity }, `alert fired: ${alert.message}`);
    } catch (error) {
      this.failures += 1;
      this.logger.error({ error }, 'alert rule evaluation pass failed');
    }
  }
}
