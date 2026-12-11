import { ALERT_RULE_TYPES, type Alert, type AlertRule, type AlertRuleType, type EvalRun, type Release } from '@promptsheon/shared';
import type { AlertSignalRepo } from '../repos/alert-signal.js';
import type { AlertRepo } from '../repos/alert.js';
import { assessEvaluationHistory } from './release-evaluation.js';

/** Window a rule is measured over when it sets none, in seconds. */
export const DEFAULT_ALERT_WINDOW_SECONDS = 300;

/** Run-duration percentile a `latency` rule is judged on. */
const LATENCY_PERCENTILE = 0.95;

/** What a rule measured on one pass: whether it is breached, and what to say if it fires. */
export interface Measurement {
  breached: boolean;
  message: string;
  details: Record<string, unknown>;
}

/** Outcome of one evaluation pass over every enabled rule. */
export interface AlertPassResult {
  fired: Alert[];
  resolved: Alert[];
  /** Rules whose measurement threw; the pass carried on with the rest. */
  failed: number;
}

/** Reads the evaluator needs from evaluation runs. */
export interface EvaluationHistory {
  findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[];
}

/** Reads the evaluator needs from releases. */
export interface ReleaseLookup {
  findByIdInOrg(id: string, organizationId: string): Release | null;
  findActivePeerInOrg(current: Release, organizationId: string): Release | null;
}

/** Minimal structured logger the evaluator reports through. */
export interface AlertEvaluatorLogger {
  warn(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

type AlertStore = Pick<AlertRepo, 'listEnabledRules' | 'findActiveAlertForRuleInOrg' | 'createAlert' | 'resolveAlertInOrg'>;
type AlertSignals = Pick<AlertSignalRepo, 'runOutcomes' | 'runDurationPercentileMs' | 'oldestDueQueuedJob' | 'spendUsd' | 'evidenceCount' | 'runsWithEvidence' | 'releasesIn'>;

function isAlertRuleType(type: string): type is AlertRuleType {
  return ALERT_RULE_TYPES.some((known) => known === type);
}

/**
 * Judges every enabled alert rule against what the system recorded in the
 * rule's window. A rule raises one alert once its condition has held for the
 * rule's `duration` seconds, and that alert is resolved when the condition
 * clears, so a lasting condition is one alert rather than one per pass.
 *
 * How long a condition has held is kept in memory: after a restart a rule's
 * `duration` is counted again from the first pass that sees the breach.
 */
export class AlertEvaluator {
  private readonly breachedSince = new Map<string, number>();
  private readonly reportedUnknownTypes = new Set<string>();

  constructor(
    private readonly alerts: AlertStore,
    private readonly signals: AlertSignals,
    private readonly evaluations: EvaluationHistory,
    private readonly releases: ReleaseLookup,
    private readonly logger: AlertEvaluatorLogger,
  ) {}

  /** Evaluates every enabled rule as of `nowMs`, raising and resolving alerts. */
  evaluate(nowMs: number = Date.now()): AlertPassResult {
    const result: AlertPassResult = { fired: [], resolved: [], failed: 0 };
    const seen = new Set<string>();
    for (const { organizationId, rule } of this.alerts.listEnabledRules()) {
      seen.add(rule.id);
      if (!isAlertRuleType(rule.type)) {
        if (!this.reportedUnknownTypes.has(rule.id)) {
          this.reportedUnknownTypes.add(rule.id);
          this.logger.warn({ ruleId: rule.id, organizationId, type: rule.type }, 'alert rule has a type no evaluator measures; it never fires');
        }
        continue;
      }
      try {
        this.settle(organizationId, rule, this.measure(organizationId, rule, rule.type, nowMs), nowMs, result);
      } catch (error) {
        result.failed += 1;
        this.logger.error({ error, ruleId: rule.id, organizationId }, 'alert rule evaluation failed');
      }
    }
    // A rule that was deleted or disabled no longer holds a breach.
    for (const ruleId of this.breachedSince.keys()) if (!seen.has(ruleId)) this.breachedSince.delete(ruleId);
    return result;
  }

  private settle(organizationId: string, rule: AlertRule, measurement: Measurement, nowMs: number, result: AlertPassResult): void {
    const active = this.alerts.findActiveAlertForRuleInOrg(rule.id, organizationId);
    if (!measurement.breached) {
      this.breachedSince.delete(rule.id);
      if (active) {
        const resolved = this.alerts.resolveAlertInOrg(active.id, organizationId);
        if (resolved) result.resolved.push(resolved);
      }
      return;
    }
    const since = this.breachedSince.get(rule.id) ?? nowMs;
    this.breachedSince.set(rule.id, since);
    if (active || nowMs - since < rule.duration * 1000) return;
    result.fired.push(this.alerts.createAlert(organizationId, {
      ruleId: rule.id,
      ruleName: rule.name,
      severity: rule.severity,
      message: measurement.message,
      details: JSON.stringify(measurement.details),
    }));
  }

  /** Measures one rule over its window ending at `nowMs`. */
  measure(organizationId: string, rule: AlertRule, type: AlertRuleType, nowMs: number): Measurement {
    const windowSeconds = rule.window > 0 ? rule.window : DEFAULT_ALERT_WINDOW_SECONDS;
    const sinceMs = nowMs - windowSeconds * 1000;
    const since = new Date(sinceMs).toISOString();
    const window = { windowSeconds, threshold: rule.threshold };
    switch (type) {
      case 'error-rate': {
        const { total, errors } = this.signals.runOutcomes(organizationId, since);
        const rate = total === 0 ? 0 : errors / total;
        return { breached: total > 0 && rate > rule.threshold, message: `${errors} of ${total} runs failed in the last ${windowSeconds}s (${(rate * 100).toFixed(1)}%)`, details: { ...window, total, errors, rate } };
      }
      case 'latency': {
        const p95 = this.signals.runDurationPercentileMs(organizationId, since, LATENCY_PERCENTILE);
        return { breached: p95 !== null && p95 > rule.threshold, message: `p95 run duration was ${Math.round(p95 ?? 0)}ms in the last ${windowSeconds}s`, details: { ...window, p95Ms: p95 } };
      }
      case 'queue-age': {
        const oldest = this.signals.oldestDueQueuedJob(organizationId, new Date(nowMs).toISOString());
        const waitedSeconds = oldest === null ? 0 : Math.max(0, (nowMs - Date.parse(oldest)) / 1000);
        return { breached: oldest !== null && waitedSeconds > rule.threshold, message: `the oldest due job has waited ${Math.round(waitedSeconds)}s to start`, details: { threshold: rule.threshold, waitedSeconds, oldestDueAt: oldest } };
      }
      case 'spend-burn': {
        const spentUsd = this.signals.spendUsd(organizationId, sinceMs);
        return { breached: spentUsd > rule.threshold, message: `$${spentUsd.toFixed(4)} of model spend in the last ${windowSeconds}s`, details: { ...window, spentUsd } };
      }
      case 'watchdog-trip': {
        const runs = this.signals.runsWithEvidence(organizationId, 'watchdog.tripped', since);
        return { breached: runs > rule.threshold, message: `a watchdog stopped part of ${runs} run(s) in the last ${windowSeconds}s`, details: { ...window, runs } };
      }
      case 'context-loss': {
        const events = this.signals.evidenceCount(organizationId, 'context.lost', since);
        return { breached: events > rule.threshold, message: `${events} context loss event(s) in the last ${windowSeconds}s`, details: { ...window, events } };
      }
      case 'eval-regression': {
        const regressed = [...this.signals.releasesIn(organizationId, 'canary'), ...this.signals.releasesIn(organizationId, 'active')]
          .map((release) => ({ releaseId: release.id, score: this.newestScore(release.id, organizationId) }))
          .filter((entry): entry is { releaseId: string; score: number } => entry.score !== null && entry.score < rule.threshold);
        return { breached: regressed.length > 0, message: `${regressed.length} live release(s) scored below ${rule.threshold} on their newest evaluation`, details: { threshold: rule.threshold, regressed } };
      }
      case 'canary-drift': {
        const drifted = this.signals.releasesIn(organizationId, 'canary').flatMap((canary) => {
          const release = this.releases.findByIdInOrg(canary.id, organizationId);
          const peer = release ? this.releases.findActivePeerInOrg(release, organizationId) : null;
          const canaryScore = this.newestScore(canary.id, organizationId);
          const activeScore = peer ? this.newestScore(peer.id, organizationId) : null;
          if (canaryScore === null || activeScore === null || !peer) return [];
          const drop = activeScore - canaryScore;
          return drop > rule.threshold ? [{ releaseId: canary.id, activeReleaseId: peer.id, canaryScore, activeScore, drop }] : [];
        });
        return { breached: drifted.length > 0, message: `${drifted.length} canary release(s) scored more than ${rule.threshold} below the active release`, details: { threshold: rule.threshold, drifted } };
      }
      case 'approval-window': {
        const waiting = this.signals.releasesIn(organizationId, 'review')
          .filter((release) => Date.parse(asIsoInstant(release.since)) <= sinceMs)
          .map((release) => ({ releaseId: release.id, inReviewSince: release.since }));
        return { breached: waiting.length > 0, message: `${waiting.length} release(s) have waited in review for more than ${windowSeconds}s`, details: { windowSeconds, waiting } };
      }
    }
  }

  /** Score of the release's newest completed evaluation, or null when it has none. */
  private newestScore(releaseId: string, organizationId: string): number | null {
    return assessEvaluationHistory(this.evaluations.findRunsByReleaseIdInOrg(releaseId, organizationId)).run?.score ?? null;
  }
}

/** Reads SQLite's `YYYY-MM-DD HH:MM:SS` (UTC) as well as ISO-8601. */
function asIsoInstant(stored: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stored) ? `${stored.replace(' ', 'T')}Z` : stored;
}
