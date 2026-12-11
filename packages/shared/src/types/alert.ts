/** Whether an alert is still `active` or has been `resolved`. */
export type AlertStatus = 'active' | 'resolved';
/** How urgent an alert or rule is: `info`, `warning` or `critical`. */
export type AlertSeverity = 'info' | 'warning' | 'critical';

/**
 * What an alert rule watches, over the rule's window (seconds):
 * - `error-rate`: share of finished runs that ended in error, 0–1.
 * - `latency`: 95th-percentile run duration, milliseconds.
 * - `queue-age`: how long the oldest due job has waited to start, seconds (not windowed).
 * - `spend-burn`: model spend booked, USD.
 * - `watchdog-trip`: runs a watchdog stopped part of, as a count.
 * - `context-loss`: times a node lost context, a retry or tool output, as a count.
 * - `eval-regression`: a canary or active release whose newest completed evaluation scored below the threshold (0–1).
 * - `canary-drift`: a canary scoring more than the threshold below the active release it would replace.
 * - `approval-window`: a release waiting in review for longer than the window.
 * Each fires when its measure exceeds the threshold, except `eval-regression`,
 * which fires when a score falls below it.
 */
export const ALERT_RULE_TYPES = [
  'error-rate',
  'latency',
  'queue-age',
  'spend-burn',
  'watchdog-trip',
  'context-loss',
  'eval-regression',
  'canary-drift',
  'approval-window',
] as const;

/** One of {@link ALERT_RULE_TYPES}. */
export type AlertRuleType = typeof ALERT_RULE_TYPES[number];

/** A rule that raises alerts: what it watches, its severity, threshold, duration and window. */
export interface AlertRule {
  id: string;
  name: string;
  type: string;
  severity: AlertSeverity;
  enabled: boolean;
  threshold: number;
  duration: number;
  window: number;
  config: string | null;
  createdAt: string;
  updatedAt: string;
}

/** An alert raised by a rule, with its status and acknowledgement. */
export interface Alert {
  id: string;
  ruleId: string | null;
  ruleName: string;
  severity: AlertSeverity;
  status: AlertStatus;
  message: string;
  details: string | null;
  triggeredAt: string;
  resolvedAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
}
