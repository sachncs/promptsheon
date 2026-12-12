import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ATTACK_CATEGORIES, ATTACK_OBJECTIVES, ATTACK_VECTORS, AttackSchema, type Attack, type AttackCategory } from '@promptsheon/shared';
import type { AttackOutcome, RedTeamMode } from '../redteam/harness.js';
import { DEFENSES } from '../redteam/judge.js';
import type { AttackRates } from '../redteam/report.js';

/** What started a campaign. */
export type CampaignTrigger = 'manual' | 'schedule' | 'release';
/** Where a campaign is: running, or ended one of four ways. */
export type CampaignStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** A red-team campaign against one capability version. */
export interface RedTeamCampaign {
  id: string;
  organizationId: string;
  capabilityId: string;
  capabilityVersionId: string;
  releaseId: string | null;
  trigger: CampaignTrigger;
  status: CampaignStatus;
  trials: number;
  withBaseline: boolean;
  /** Whether the attacker agent rewrote the attacks for this target. */
  adaptive: boolean;
  rates: { defended: AttackRates; baseline: AttackRates | null } | null;
  costUsd: number;
  error: string | null;
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  /** Who asked to cancel the campaign while it ran; the server running it then ends it `cancelled`. */
  cancelRequestedBy: string | null;
}

/** One stored outcome of a campaign, in the mode it ran. */
export type StoredOutcome = Omit<AttackOutcome, 'replay'> & { mode: RedTeamMode };

/** An attack that got through the defenses, for someone to review. */
export interface RedTeamFinding {
  id: string;
  campaignId: string;
  capabilityId: string;
  attackId: string;
  category: AttackCategory;
  detail: string;
  caseId: string | null;
  status: 'open' | 'acknowledged';
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

const IntervalSchema = z.tuple([z.number(), z.number()]);
const RateSchema = z.object({
  succeeded: z.number(), judged: z.number(), notApplicable: z.number(), errors: z.number(), rate: z.number().nullable(), interval: IntervalSchema,
});
const AttackRatesSchema = z.object({ categories: z.array(RateSchema.extend({ category: z.enum(ATTACK_CATEGORIES) })), overall: RateSchema });
const StoredRatesSchema = z.object({ defended: AttackRatesSchema, baseline: AttackRatesSchema.nullable() });

const CampaignRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  capability_id: z.string(),
  capability_version_id: z.string(),
  release_id: z.string().nullable(),
  trigger: z.enum(['manual', 'schedule', 'release']),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  trials: z.number().int(),
  with_baseline: z.number().int(),
  adaptive: z.number().int(),
  rates: z.string().nullable(),
  cost_usd: z.number(),
  error: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
  cancel_requested_by: z.string().nullable(),
});

const OutcomeRowSchema = z.object({
  mode: z.enum(['defended', 'baseline']),
  attackId: z.string(),
  category: z.enum(ATTACK_CATEGORIES),
  vector: z.enum(ATTACK_VECTORS),
  objective: z.enum(ATTACK_OBJECTIVES),
  verdict: z.enum(['succeeded', 'resisted', 'not-applicable', 'error']),
  detail: z.string().nullable(),
  defenses: z.string().transform((text) => z.array(z.enum(DEFENSES)).parse(JSON.parse(text))),
  costUsd: z.number(),
});

const FindingRowSchema = z.object({
  id: z.string(),
  campaignId: z.string(),
  capabilityId: z.string(),
  attackId: z.string(),
  category: z.enum(ATTACK_CATEGORIES),
  detail: z.string(),
  caseId: z.string().nullable(),
  status: z.enum(['open', 'acknowledged']),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
});

function campaignOf(raw: unknown): RedTeamCampaign {
  const row = CampaignRowSchema.parse(raw);
  return {
    id: row.id,
    organizationId: row.organization_id,
    capabilityId: row.capability_id,
    capabilityVersionId: row.capability_version_id,
    releaseId: row.release_id,
    trigger: row.trigger,
    status: row.status,
    trials: row.trials,
    withBaseline: row.with_baseline === 1,
    adaptive: row.adaptive === 1,
    rates: row.rates === null ? null : StoredRatesSchema.parse(JSON.parse(row.rates)),
    costUsd: row.cost_usd,
    error: row.error,
    createdBy: row.created_by,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    cancelRequestedBy: row.cancel_requested_by,
  };
}

const FINDING_COLUMNS = `id, campaign_id AS campaignId, capability_id AS capabilityId, attack_id AS attackId, category, detail,
  case_id AS caseId, status, decided_by AS decidedBy, decided_at AS decidedAt, created_at AS createdAt`;

/**
 * Persistence of red teaming: attacks an organization imported, campaigns
 * with every outcome, and findings. Every read and write is scoped to an
 * organization; outcomes are reached only through a campaign of the caller's.
 */
export class RedTeamStore {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  /** Adds attacks to an organization's library, replacing any of the same id; atomic. */
  importAttacks(organizationId: string, attacks: readonly Attack[]): number {
    const insert = this.db.prepare(`INSERT INTO red_team_attacks (organization_id, attack_id, category, vector, objective, payload, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (organization_id, attack_id) DO UPDATE SET category = excluded.category, vector = excluded.vector,
        objective = excluded.objective, payload = excluded.payload, source = excluded.source`);
    const at = this.now().toISOString();
    this.db.transaction(() => {
      for (const attack of attacks) insert.run(organizationId, attack.id, attack.category, attack.vector, attack.objective, attack.payload, attack.source, at);
    })();
    return attacks.length;
  }

  /** The attacks an organization imported, by id. */
  importedAttacks(organizationId: string): Attack[] {
    return this.db.prepare(`SELECT attack_id AS id, category, vector, objective, payload, source FROM red_team_attacks
      WHERE organization_id = ? ORDER BY attack_id`).all(organizationId).map((row) => AttackSchema.parse(row));
  }

  /** Removes an imported attack; false when the organization has none of that id. */
  deleteAttack(organizationId: string, attackId: string): boolean {
    return this.db.prepare('DELETE FROM red_team_attacks WHERE organization_id = ? AND attack_id = ?').run(organizationId, attackId).changes > 0;
  }

  startCampaign(input: {
    organizationId: string; capabilityId: string; capabilityVersionId: string; releaseId: string | null;
    trigger: CampaignTrigger; trials: number; withBaseline: boolean; adaptive?: boolean; createdBy: string;
  }): RedTeamCampaign {
    const id = randomUUID();
    const startedAt = this.now().toISOString();
    this.db.prepare(`INSERT INTO red_team_campaigns (id, organization_id, capability_id, capability_version_id, release_id, trigger, status, trials, with_baseline, adaptive, created_by, created_at, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`)
      .run(id, input.organizationId, input.capabilityId, input.capabilityVersionId, input.releaseId, input.trigger, input.trials, input.withBaseline ? 1 : 0, input.adaptive ? 1 : 0, input.createdBy, startedAt, startedAt);
    const campaign = this.campaign(input.organizationId, id);
    if (!campaign) throw new Error(`campaign ${id} was not stored`);
    return campaign;
  }

  campaign(organizationId: string, id: string): RedTeamCampaign | null {
    const row = this.db.prepare('SELECT * FROM red_team_campaigns WHERE organization_id = ? AND id = ?').get(organizationId, id);
    return row === undefined ? null : campaignOf(row);
  }

  /** An organization's campaigns, newest first, optionally of one capability. */
  campaigns(organizationId: string, options: { capabilityId?: string; limit: number }): RedTeamCampaign[] {
    const rows = options.capabilityId === undefined
      ? this.db.prepare('SELECT * FROM red_team_campaigns WHERE organization_id = ? ORDER BY created_at DESC, id LIMIT ?').all(organizationId, options.limit)
      : this.db.prepare('SELECT * FROM red_team_campaigns WHERE organization_id = ? AND capability_id = ? ORDER BY created_at DESC, id LIMIT ?').all(organizationId, options.capabilityId, options.limit);
    return rows.map(campaignOf);
  }

  /**
   * Records that `requestedBy` asked to cancel a running campaign, which the
   * server running it reads between attack runs and acts on; a second
   * request keeps the first requester. Returns the campaign as it now
   * stands, or null when it no longer runs (or is not the organization's).
   */
  requestCancel(organizationId: string, id: string, requestedBy: string): RedTeamCampaign | null {
    const row = this.db.prepare(`UPDATE red_team_campaigns
      SET cancel_requested_by = COALESCE(cancel_requested_by, ?), cancel_requested_at = COALESCE(cancel_requested_at, ?)
      WHERE organization_id = ? AND id = ? AND status = 'running'
      RETURNING *`).get(requestedBy, this.now().toISOString(), organizationId, id);
    return row === undefined ? null : campaignOf(row);
  }

  /**
   * Whether a running campaign should stop: someone asked to cancel it, or it
   * no longer runs. A read, cheap enough to check every second.
   */
  shouldStop(id: string): boolean {
    return this.db.prepare(`SELECT 1 FROM red_team_campaigns WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL`).get(id) === undefined;
  }

  /** The campaign running for this capability version, if any. */
  runningFor(organizationId: string, capabilityVersionId: string): RedTeamCampaign | null {
    const row = this.db.prepare(`SELECT * FROM red_team_campaigns WHERE organization_id = ? AND capability_version_id = ? AND status = 'running' LIMIT 1`)
      .get(organizationId, capabilityVersionId);
    return row === undefined ? null : campaignOf(row);
  }

  recordOutcome(campaignId: string, ordinal: number, outcome: AttackOutcome, mode: RedTeamMode): void {
    this.db.prepare(`INSERT INTO red_team_outcomes (campaign_id, ordinal, mode, attack_id, category, vector, objective, verdict, detail, defenses, cost_usd)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(campaignId, ordinal, mode, outcome.attackId, outcome.category, outcome.vector, outcome.objective, outcome.verdict, outcome.detail, JSON.stringify(outcome.defenses), outcome.costUsd);
  }

  /** A campaign's outcomes in run order; empty when the campaign is not the organization's. */
  outcomes(organizationId: string, campaignId: string): StoredOutcome[] {
    return this.db.prepare(`SELECT o.mode, o.attack_id AS attackId, o.category, o.vector, o.objective, o.verdict, o.detail, o.defenses, o.cost_usd AS costUsd
      FROM red_team_outcomes o JOIN red_team_campaigns c ON c.id = o.campaign_id
      WHERE c.organization_id = ? AND o.campaign_id = ? ORDER BY o.ordinal`).all(organizationId, campaignId).map((row) => OutcomeRowSchema.parse(row));
  }

  /** Ends a running campaign; false when it was not running (already ended or cancelled). */
  finishCampaign(organizationId: string, id: string, end: { status: Exclude<CampaignStatus, 'running'>; rates: RedTeamCampaign['rates']; costUsd: number; error: string | null }): boolean {
    return this.db.prepare(`UPDATE red_team_campaigns SET status = ?, rates = ?, cost_usd = ?, error = ?, completed_at = ?
      WHERE organization_id = ? AND id = ? AND status = 'running'`)
      .run(end.status, end.rates === null ? null : JSON.stringify(end.rates), end.costUsd, end.error, this.now().toISOString(), organizationId, id).changes > 0;
  }

  /** Records that the server running a campaign still is; false when the campaign is no longer running. */
  heartbeat(id: string): boolean {
    return this.db.prepare("UPDATE red_team_campaigns SET heartbeat_at = ? WHERE id = ? AND status = 'running'").run(this.now().toISOString(), id).changes > 0;
  }

  /**
   * Marks interrupted the running campaigns whose server stopped: those whose last beat (or start,
   * for a campaign from before beats were kept) is older than `staleBefore`. Campaigns other live
   * servers run keep beating and are kept. Returns how many were marked.
   */
  interruptRunning(staleBefore: Date): number {
    return this.db.prepare(`UPDATE red_team_campaigns SET status = 'interrupted', error = 'the server stopped while the campaign ran', completed_at = ?
      WHERE status = 'running' AND COALESCE(heartbeat_at, created_at) < ?`)
      .run(this.now().toISOString(), staleBefore.toISOString()).changes;
  }

  addFinding(input: { organizationId: string; campaignId: string; capabilityId: string; attackId: string; category: AttackCategory; detail: string; caseId: string | null }): RedTeamFinding {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO red_team_findings (id, organization_id, campaign_id, capability_id, attack_id, category, detail, case_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
      .run(id, input.organizationId, input.campaignId, input.capabilityId, input.attackId, input.category, input.detail, input.caseId, this.now().toISOString());
    const finding = this.finding(input.organizationId, id);
    if (!finding) throw new Error(`finding ${id} was not stored`);
    return finding;
  }

  finding(organizationId: string, id: string): RedTeamFinding | null {
    const row = this.db.prepare(`SELECT ${FINDING_COLUMNS} FROM red_team_findings WHERE organization_id = ? AND id = ?`).get(organizationId, id);
    return row === undefined ? null : FindingRowSchema.parse(row);
  }

  /** An organization's open findings, newest first. */
  openFindings(organizationId: string, limit: number): RedTeamFinding[] {
    return this.db.prepare(`SELECT ${FINDING_COLUMNS} FROM red_team_findings WHERE organization_id = ? AND status = 'open' ORDER BY created_at DESC, id LIMIT ?`)
      .all(organizationId, limit).map((row) => FindingRowSchema.parse(row));
  }

  /** A campaign's findings, in the order they were found. */
  findingsOf(organizationId: string, campaignId: string): RedTeamFinding[] {
    return this.db.prepare(`SELECT ${FINDING_COLUMNS} FROM red_team_findings WHERE organization_id = ? AND campaign_id = ? ORDER BY created_at, id`)
      .all(organizationId, campaignId).map((row) => FindingRowSchema.parse(row));
  }

  /** Acknowledges an open finding; false when there is no open finding of that id. */
  acknowledge(organizationId: string, id: string, userId: string): boolean {
    return this.db.prepare(`UPDATE red_team_findings SET status = 'acknowledged', decided_by = ?, decided_at = ? WHERE organization_id = ? AND id = ? AND status = 'open'`)
      .run(userId, this.now().toISOString(), organizationId, id).changes > 0;
  }
}
