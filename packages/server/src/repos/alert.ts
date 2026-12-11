import type { AlertRule, Alert } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';

const AlertRuleRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  severity: z.enum(['info', 'warning', 'critical']),
  enabled: z.number().int(),
  threshold: z.number(),
  duration: z.number().int(),
  window: z.number().int(),
  config: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const AlertRowSchema = z.object({
  id: z.string(),
  rule_id: z.string().nullable(),
  rule_name: z.string(),
  severity: z.enum(['info', 'warning', 'critical']),
  status: z.enum(['active', 'resolved']),
  message: z.string(),
  details: z.string().nullable(),
  triggered_at: z.string(),
  resolved_at: z.string().nullable(),
  acknowledged_at: z.string().nullable(),
  acknowledged_by: z.string().nullable(),
});

const OrganizationRowSchema = z.object({ organization_id: z.string() });

function toAlertRule(row: unknown): AlertRule {
  const value = AlertRuleRowSchema.parse(row);
  return {
    id: value.id,
    name: value.name,
    type: value.type,
    severity: value.severity,
    enabled: value.enabled === 1,
    threshold: value.threshold,
    duration: value.duration,
    window: value.window,
    config: value.config,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
}

function toAlert(row: unknown): Alert {
  const value = AlertRowSchema.parse(row);
  return {
    id: value.id,
    ruleId: value.rule_id,
    ruleName: value.rule_name,
    severity: value.severity,
    status: value.status,
    message: value.message,
    details: value.details,
    triggeredAt: value.triggered_at,
    resolvedAt: value.resolved_at,
    acknowledgedAt: value.acknowledged_at,
    acknowledgedBy: value.acknowledged_by,
  };
}

/** Fields of an alert rule a caller may set when creating it. */
export interface AlertRuleInput {
  name: string;
  type: string;
  severity: AlertRule['severity'];
  enabled?: boolean;
  threshold?: number;
  duration?: number;
  window?: number;
  config?: string;
}

/** Fields of an alert rule a caller may change. */
export type AlertRuleChanges = Partial<Omit<AlertRule, 'id' | 'createdAt' | 'updatedAt'>>;

/**
 * SQLite repository for the `alert_rules` and `alerts` tables, using prepared
 * statements. Every operation is scoped to one organization: a row owned by
 * another organization (or by none) behaves exactly like a missing row.
 */
export class AlertRepo {
  constructor(private readonly db: Database.Database) {}

  /** The organization's alert rules. */
  findRulesInOrg(organizationId: string): AlertRule[] {
    return this.db.prepare('SELECT * FROM alert_rules WHERE organization_id = ? ORDER BY created_at, id')
      .all(organizationId)
      .map(toAlertRule);
  }

  /** The organization's rule `id`, or null when it does not exist in that organization. */
  findRuleByIdInOrg(id: string, organizationId: string): AlertRule | null {
    const row = this.db.prepare('SELECT * FROM alert_rules WHERE id = ? AND organization_id = ?').get(id, organizationId);
    return row ? toAlertRule(row) : null;
  }

  /** Creates a rule owned by `organizationId`. */
  createRuleInOrg(organizationId: string, data: AlertRuleInput): AlertRule {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO alert_rules (id, organization_id, name, type, severity, enabled, threshold, duration, window, config, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, organizationId, data.name, data.type, data.severity, data.enabled === false ? 0 : 1,
      data.threshold ?? 0, data.duration ?? 0, data.window ?? 0, data.config ?? null, now, now,
    );
    const created = this.findRuleByIdInOrg(id, organizationId);
    if (!created) throw new Error(`alert rule ${id} was not persisted`);
    return created;
  }

  /** Applies `changes` to the organization's rule; null when it does not exist in that organization. */
  updateRuleInOrg(id: string, organizationId: string, changes: AlertRuleChanges): AlertRule | null {
    const existing = this.findRuleByIdInOrg(id, organizationId);
    if (!existing) return null;
    const merged = { ...existing, ...changes };
    this.db.prepare(
      `UPDATE alert_rules
       SET name = ?, type = ?, severity = ?, enabled = ?, threshold = ?, duration = ?, window = ?, config = ?, updated_at = ?
       WHERE id = ? AND organization_id = ?`,
    ).run(
      merged.name, merged.type, merged.severity, merged.enabled ? 1 : 0, merged.threshold, merged.duration,
      merged.window, merged.config, new Date().toISOString(), id, organizationId,
    );
    return this.findRuleByIdInOrg(id, organizationId);
  }

  /** Deletes the organization's rule; false when it does not exist in that organization. */
  deleteRuleInOrg(id: string, organizationId: string): boolean {
    return this.db.prepare('DELETE FROM alert_rules WHERE id = ? AND organization_id = ?').run(id, organizationId).changes > 0;
  }

  /** Every enabled rule of every organization, for the evaluator's sweep. */
  listEnabledRules(): Array<{ organizationId: string; rule: AlertRule }> {
    return this.db.prepare('SELECT * FROM alert_rules WHERE enabled = 1 AND organization_id IS NOT NULL ORDER BY organization_id, created_at, id')
      .all()
      .map((row) => ({ organizationId: OrganizationRowSchema.parse(row).organization_id, rule: toAlertRule(row) }));
  }

  /** The rule's alert that is still active in the organization, or null. */
  findActiveAlertForRuleInOrg(ruleId: string, organizationId: string): Alert | null {
    const row = this.db.prepare("SELECT * FROM alerts WHERE rule_id = ? AND organization_id = ? AND status = 'active' ORDER BY triggered_at DESC, id LIMIT 1")
      .get(ruleId, organizationId);
    return row ? toAlert(row) : null;
  }

  /** Marks the organization's active alert resolved; null when it is not active there. */
  resolveAlertInOrg(id: string, organizationId: string): Alert | null {
    const result = this.db.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ? AND organization_id = ? AND status = 'active'")
      .run(new Date().toISOString(), id, organizationId);
    return result.changes > 0 ? this.findAlertByIdInOrg(id, organizationId) : null;
  }

  /** The organization's alerts, optionally filtered by status. */
  findAlertsInOrg(organizationId: string, status?: string): Alert[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM alerts WHERE organization_id = ? AND status = ? ORDER BY triggered_at, id').all(organizationId, status)
      : this.db.prepare('SELECT * FROM alerts WHERE organization_id = ? ORDER BY triggered_at, id').all(organizationId);
    return rows.map(toAlert);
  }

  /** Raises an active alert owned by `organizationId`. */
  createAlert(
    organizationId: string,
    data: { ruleId: string | null; ruleName: string; severity: Alert['severity']; message: string; details?: string },
  ): Alert {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO alerts (id, organization_id, rule_id, rule_name, severity, status, message, details, triggered_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(id, organizationId, data.ruleId, data.ruleName, data.severity, data.message, data.details ?? '', now);
    const created = this.findAlertByIdInOrg(id, organizationId);
    if (!created) throw new Error(`alert ${id} was not persisted`);
    return created;
  }

  /** Marks the organization's alert acknowledged by `userId`; null when it does not exist in that organization. */
  acknowledgeAlertInOrg(id: string, organizationId: string, userId: string): Alert | null {
    const result = this.db.prepare(
      'UPDATE alerts SET acknowledged_at = ?, acknowledged_by = ? WHERE id = ? AND organization_id = ?',
    ).run(new Date().toISOString(), userId, id, organizationId);
    return result.changes > 0 ? this.findAlertByIdInOrg(id, organizationId) : null;
  }

  private findAlertByIdInOrg(id: string, organizationId: string): Alert | null {
    const row = this.db.prepare('SELECT * FROM alerts WHERE id = ? AND organization_id = ?').get(id, organizationId);
    return row ? toAlert(row) : null;
  }
}
