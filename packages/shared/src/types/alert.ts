/** Whether an alert is still `active` or has been `resolved`. */
export type AlertStatus = 'active' | 'resolved';
/** How urgent an alert or rule is: `info`, `warning` or `critical`. */
export type AlertSeverity = 'info' | 'warning' | 'critical';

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
