import { AUTONOMY_LEVELS, type AutonomyChange, type AutonomyLevel, type AutonomySettings, type DecisionRecord, type DecisionStore, type NewDecision } from '../repos/decisions.js';
import type { AuditWriter } from './release-service.js';

/** Things the platform may do on its own, each allowed from one autonomy level up. */
export const AUTONOMOUS_ACTIONS = {
  /** Read traces and evaluations, mine failures and report them. */
  observe: 'observe',
  /** Spend on evolving an agent, add cases mined from failures, and file proposals. */
  evolve: 'propose',
  /** Approve a candidate that passed its evaluation and start it as a canary. */
  canary: 'auto-canary',
  /** Make a canary that held up the active release. */
  promote: 'auto-promote',
} as const satisfies Record<string, AutonomyLevel>;
/** One of the keys of {@link AUTONOMOUS_ACTIONS}. */
export type AutonomousAction = keyof typeof AUTONOMOUS_ACTIONS;

/** Window the daily caps are counted over. */
const CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Backoff after the first failed autonomous action; it doubles with each failure in a row. */
const BASE_BACKOFF_MS = 5 * 60 * 1000;
/** Longest backoff, so a failing loop still retries once a day. */
const MAX_BACKOFF_MS = CAP_WINDOW_MS;

/** Why the platform may not act on its own right now. */
export type AutonomyRefusal =
  | { kind: 'halted'; reason: string }
  | { kind: 'level'; level: AutonomyLevel; required: AutonomyLevel }
  | { kind: 'backoff'; until: string }
  | { kind: 'action-cap'; limit: number }
  | { kind: 'spend-cap'; limitUsd: number; spentUsd: number };

/** A permit to act, or why not. */
export type AutonomyPermit = { ok: true; level: AutonomyLevel } | { ok: false; refusal: AutonomyRefusal };

/** Human-readable reason for a refusal, for logs and the UI. */
export function describeRefusal(refusal: AutonomyRefusal): string {
  switch (refusal.kind) {
    case 'halted': return `autonomy is halted: ${refusal.reason}`;
    case 'level': return `the organization's autonomy level is ${refusal.level}; this needs ${refusal.required}`;
    case 'backoff': return `backing off after failed autonomous actions until ${refusal.until}`;
    case 'action-cap': return `the daily cap of ${refusal.limit} autonomous actions is reached`;
    case 'spend-cap': return `the daily autonomous budget of $${refusal.limitUsd.toFixed(2)} is spent ($${refusal.spentUsd.toFixed(2)} so far)`;
  }
}

/** Dependencies of {@link AutonomyGovernor}. */
export interface AutonomyGovernorDeps {
  store: DecisionStore;
  audit: AuditWriter;
  now?: () => Date;
  /**
   * Runs `work` in one database transaction, so a settings change, its
   * decision record and its audit entry are kept together or not at all.
   * Without it each write commits on its own.
   */
  atomically?: <T>(work: () => T) => T;
}

/**
 * Decides whether the platform may act on its own for an organization, and
 * records every decision anyone makes about its agents. The platform acts
 * only within the organization's autonomy level and daily caps on actions
 * and spend, never while the kill switch is on, and not during the backoff
 * that follows failed actions. Every decision is written to the
 * organization's decision records and to the tamper-evident audit chain.
 */
export class AutonomyGovernor {
  private readonly now: () => Date;

  constructor(private readonly deps: AutonomyGovernorDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  settings(organizationId: string): AutonomySettings {
    return this.deps.store.settings(organizationId);
  }

  /** What the platform did on its own in the caps' window: the actions and spend the daily caps count. */
  usage(organizationId: string): { actions: number; spentUsd: number; windowHours: number } {
    const includeScheduled = this.deps.store.settings(organizationId).countScheduledWork;
    return { ...this.deps.store.platformActivitySince(organizationId, new Date(this.now().getTime() - CAP_WINDOW_MS), includeScheduled), windowHours: CAP_WINDOW_MS / 3_600_000 };
  }

  /** Whether the platform may take `action` now, expecting to spend `estimatedCostUsd`. */
  permit(organizationId: string, action: AutonomousAction, estimatedCostUsd = 0): AutonomyPermit {
    const settings = this.deps.store.settings(organizationId);
    if (settings.halted) return { ok: false, refusal: { kind: 'halted', reason: settings.haltReason ?? 'halted by an administrator' } };
    const required = AUTONOMOUS_ACTIONS[action];
    if (AUTONOMY_LEVELS.indexOf(settings.level) < AUTONOMY_LEVELS.indexOf(required)) return { ok: false, refusal: { kind: 'level', level: settings.level, required } };
    const now = this.now();
    if (settings.backoffUntil && Date.parse(settings.backoffUntil) > now.getTime()) return { ok: false, refusal: { kind: 'backoff', until: settings.backoffUntil } };
    const activity = this.deps.store.platformActivitySince(organizationId, new Date(now.getTime() - CAP_WINDOW_MS), settings.countScheduledWork);
    if (activity.actions >= settings.maxActionsPerDay) return { ok: false, refusal: { kind: 'action-cap', limit: settings.maxActionsPerDay } };
    if (activity.spentUsd + estimatedCostUsd > settings.maxSpendUsdPerDay) {
      return { ok: false, refusal: { kind: 'spend-cap', limitUsd: settings.maxSpendUsdPerDay, spentUsd: activity.spentUsd } };
    }
    return { ok: true, level: settings.level };
  }

  /**
   * Whether a scheduled canary rotation may change traffic now. The schedule a person set up is the
   * instruction, so only the organization's own choice can refuse it: with
   * `canaryRotationNeedsAutoPromote` on, a level below auto-promote does.
   */
  permitCanaryRotation(organizationId: string): AutonomyPermit {
    const settings = this.deps.store.settings(organizationId);
    const required: AutonomyLevel = 'auto-promote';
    if (settings.canaryRotationNeedsAutoPromote && AUTONOMY_LEVELS.indexOf(settings.level) < AUTONOMY_LEVELS.indexOf(required)) {
      return { ok: false, refusal: { kind: 'level', level: settings.level, required } };
    }
    return { ok: true, level: settings.level };
  }

  /** Records an action the platform took on its own, at the organization's current level. */
  recordPlatform(organizationId: string, decision: Omit<NewDecision, 'actorKind' | 'autonomyLevel'>): DecisionRecord {
    return this.record(organizationId, { ...decision, actorKind: 'platform', autonomyLevel: this.deps.store.settings(organizationId).level });
  }

  /**
   * Records work the platform did on a standing instruction, such as a
   * schedule a person set up. It counts toward the daily caps only when the
   * organization chose so (`countScheduledWork`).
   */
  recordScheduled(organizationId: string, decision: Omit<NewDecision, 'actorKind' | 'autonomyLevel' | 'scheduled'>): DecisionRecord {
    return this.record(organizationId, { ...decision, actorKind: 'platform', autonomyLevel: this.deps.store.settings(organizationId).level, scheduled: true });
  }

  /** Records a person's decision. */
  recordPerson(organizationId: string, userId: string, decision: Omit<NewDecision, 'actorKind' | 'actorId' | 'autonomyLevel'>): DecisionRecord {
    return this.record(organizationId, { ...decision, actorKind: 'person', actorId: userId, autonomyLevel: null });
  }

  /**
   * Closes out an autonomous action: records what it spent and how it ended
   * on its decision, and starts or doubles the backoff after a failure or
   * clears it after a success.
   */
  complete(organizationId: string, decisionId: string, result: { succeeded: boolean; costUsd: number; outcome: Record<string, unknown> }): void {
    this.settle(organizationId, decisionId, result);
    this.deps.store.recordOutcome(organizationId, result.succeeded, (failures) => new Date(this.now().getTime() + Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (failures - 1))));
  }

  /**
   * Closes out work the platform did on a person's standing instruction (a
   * schedule), which the governor did not permit and so does not brake:
   * records what it spent and how it ended on its decision, and leaves the
   * backoff alone. The spend still counts toward the daily caps of the
   * organization's own autonomous actions.
   */
  settle(organizationId: string, decisionId: string, result: { succeeded: boolean; costUsd: number; outcome: Record<string, unknown> }): void {
    // The outcome and its audit entry commit together, so spend counted toward the caps is never unaudited.
    this.atomically(() => {
      this.deps.store.complete(organizationId, decisionId, result.costUsd, result.outcome);
      this.deps.audit.append({
        userId: 'system',
        action: 'decision.completed',
        resource: 'decision',
        details: JSON.stringify({ organizationId, decisionId, succeeded: result.succeeded, costUsd: result.costUsd }),
        resourceKind: 'decision',
        resourceId: decisionId,
        organizationId,
      });
    });
  }

  /** Changes the level and daily caps; recorded as the person's decision. */
  configure(organizationId: string, userId: string, change: AutonomyChange): AutonomySettings {
    return this.atomically(() => {
      const settings = this.deps.store.configure(organizationId, change, userId);
      this.recordPerson(organizationId, userId, { action: 'autonomy.configured', subjectKind: 'organization', subjectId: organizationId, reason: `level ${change.level}`, evidence: { ...change } });
      return settings;
    });
  }

  /** Sets or clears the kill switch; recorded as the person's decision. */
  setHalted(organizationId: string, userId: string, halted: boolean, reason: string): AutonomySettings {
    return this.atomically(() => {
      const settings = this.deps.store.setHalted(organizationId, halted, halted ? reason : null, userId);
      this.recordPerson(organizationId, userId, { action: halted ? 'autonomy.halted' : 'autonomy.resumed', subjectKind: 'organization', subjectId: organizationId, reason, evidence: {} });
      return settings;
    });
  }

  private atomically<T>(work: () => T): T {
    return this.deps.atomically ? this.deps.atomically(work) : work();
  }

  private record(organizationId: string, decision: NewDecision): DecisionRecord {
    return this.atomically(() => this.recordAndAudit(organizationId, decision));
  }

  private recordAndAudit(organizationId: string, decision: NewDecision): DecisionRecord {
    const record = this.deps.store.record(organizationId, decision);
    this.deps.audit.append({
      userId: decision.actorKind === 'person' ? decision.actorId : 'system',
      action: decision.action,
      resource: decision.subjectKind,
      details: JSON.stringify({ organizationId, decisionId: record.id, actor: `${decision.actorKind}:${decision.actorId}`, reason: decision.reason, autonomyLevel: record.autonomyLevel }),
      resourceKind: decision.subjectKind,
      resourceId: decision.subjectId,
      organizationId,
    });
    return record;
  }
}
