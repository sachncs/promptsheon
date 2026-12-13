import type Database from 'better-sqlite3';
import { z } from 'zod';
import { canonicalJson, IntentImpactSchema, IntentPlanSchema, IntentSpecSchema, type IntentPlan, type IntentSpec } from '@promptsheon/shared';
import { DATA_CLASSES, type DataClass } from '../application/execution-ports.js';

/** What made a version of an intent. */
export type IntentVersionCause = 'elicited' | 'answered' | 'example-reviewed';

/** A question shown with a version, about one open assumption. */
export interface StoredIntentQuestion {
  assumptionId: string;
  impact: z.infer<typeof IntentImpactSchema>;
  question: string;
}

/** One version in an intent's history. */
export interface IntentVersion {
  seq: number;
  hash: string;
  spec: IntentSpec;
  restatement: string;
  questions: StoredIntentQuestion[];
  cause: IntentVersionCause;
  createdBy: string;
  createdAt: string;
}

/** An intent with its current version. */
export interface Intent {
  id: string;
  orgId: string;
  workspaceId: string;
  request: string;
  createdBy: string;
  /** Sequence number of the version the user confirmed for building, if any. */
  confirmedSeq: number | null;
  createdAt: string;
  updatedAt: string;
  head: IntentVersion;
}

/** A stored plan and who made it, for the intent version named in `plan.intentSeq`. */
export interface StoredIntentPlan {
  plan: IntentPlan;
  createdBy: string;
  createdAt: string;
}

const PlanRowSchema = z.object({ plan_json: z.string(), created_by: z.string(), created_at: z.string() });

/** Whether access a build asked for has been granted. */
export type GrantStatus = 'pending' | 'granted' | 'denied';

/**
 * A person's decision on an access request: a grant lasts until it expires
 * or its calls run out, and lets the tool touch data no more sensitive than
 * its ceiling.
 */
export type GrantDecision = { status: 'granted'; expiresAt: string; maxCalls: number; dataCeiling: DataClass } | { status: 'denied' };

/** One access request of a build, and its decision once made. */
export interface IntentGrantRequest {
  id: string;
  resource: string;
  access: 'read' | 'write' | 'execute';
  reason: string;
  status: GrantStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  /** When a granted request stops counting; null on requests not granted, and on grants made before grants expired. */
  expiresAt: string | null;
  /** The most calls a grant allows; null on requests not granted, and on grants made before grants had budgets. */
  maxCalls: number | null;
  /** Calls the agent has made under the grant. */
  callsUsed: number;
  /** The most sensitive data the granted tool may touch; null as for `maxCalls`, meaning no ceiling. */
  dataCeiling: DataClass | null;
}

/** The catalog tools an intent-built manifest asked to execute, split by what a person has decided. */
export interface ManifestToolAccess {
  /** Granted, not yet expired, and with calls left. */
  granted: string[];
  /** Not decided yet. */
  pending: string[];
  /** For each granted tool, its grant and the data ceiling the grant set, if any. */
  limits: Record<string, { grantId: string; dataCeiling: DataClass | null }>;
}

/** A release made from a built capability version. */
export interface IntentBuildRelease {
  id: string;
  environment: string;
  status: string;
}

/** A capability version built from an intent plan, with what came from and after it. */
export interface IntentBuild {
  id: string;
  /** The intent version whose plan was built. */
  seq: number;
  capabilityId: string;
  capabilityVersionId: string;
  version: number;
  manifestHash: string;
  devDatasetId: string | null;
  sealedDatasetId: string | null;
  createdBy: string;
  createdAt: string;
  grants: IntentGrantRequest[];
  releases: IntentBuildRelease[];
}

/**
 * An access request of one of an organization's intent builds, with the
 * intent and capability version it is for and, once decided, who decided it.
 */
export interface AccessRequest extends IntentGrantRequest {
  intentId: string;
  /** The goal of the intent version that was built. */
  intentGoal: string;
  buildId: string;
  /** The intent version that was built. */
  buildSeq: number;
  capabilityId: string;
  capabilityVersion: number;
  manifestHash: string;
  /** Who made the build, and so may not decide its requests. */
  requestedBy: string;
  requestedAt: string;
  /** The email of the person who decided it; null while pending or when that user is gone. */
  deciderEmail: string | null;
}

/** A build to record; the capability version and datasets already exist. */
export interface NewIntentBuild {
  id: string;
  intentId: string;
  seq: number;
  capabilityVersionId: string;
  devDatasetId: string | null;
  sealedDatasetId: string | null;
  createdBy: string;
  createdAt: string;
  grants: Array<{ resource: string; access: IntentGrantRequest['access']; reason: string }>;
}

/**
 * Orders intent builds (aliased `b`) newest first. Two builds made within the
 * same millisecond share `created_at`, and their ids are random UUIDs, so the
 * tiebreak is the insertion order SQLite keeps in `rowid`.
 */
const NEWEST_BUILD_FIRST = 'b.created_at DESC, b.rowid DESC';

const BuildRowSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  capability_id: z.string(),
  capability_version_id: z.string(),
  version: z.number().int(),
  manifest_hash: z.string(),
  dev_dataset_id: z.string().nullable(),
  sealed_dataset_id: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
});

const GrantRowSchema = z.object({
  id: z.string(),
  resource: z.string(),
  access: z.enum(['read', 'write', 'execute']),
  reason: z.string(),
  status: z.enum(['pending', 'granted', 'denied']),
  decided_by: z.string().nullable(),
  decided_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  max_calls: z.number().int().nullable(),
  calls_used: z.number().int(),
  data_ceiling: z.enum(DATA_CLASSES).nullable(),
});

const AccessRequestRowSchema = GrantRowSchema.extend({
  intent_id: z.string(),
  spec_json: z.string(),
  build_id: z.string(),
  seq: z.number().int(),
  capability_id: z.string(),
  version: z.number().int(),
  manifest_hash: z.string(),
  created_by: z.string(),
  created_at: z.string(),
  decider_email: z.string().nullable(),
});

const ReleaseRowSchema = z.object({ id: z.string(), environment: z.string(), status: z.string() });

/** A version to append, with its content address already computed. */
export type NewIntentVersion = Omit<IntentVersion, 'seq'>;

const QuestionsSchema = z.array(z.strictObject({
  assumptionId: z.string(),
  impact: IntentImpactSchema,
  question: z.string(),
}));

const IntentRowSchema = z.object({
  id: z.string(),
  org_id: z.string(),
  workspace_id: z.string(),
  request: z.string(),
  created_by: z.string(),
  head_seq: z.number().int(),
  confirmed_seq: z.number().int().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const VersionRowSchema = z.object({
  seq: z.number().int(),
  hash: z.string(),
  spec_json: z.string(),
  restatement: z.string(),
  questions_json: z.string(),
  cause: z.enum(['elicited', 'answered', 'example-reviewed']),
  created_by: z.string(),
  created_at: z.string(),
});

function toVersion(row: unknown): IntentVersion {
  const version = VersionRowSchema.parse(row);
  return {
    seq: version.seq,
    hash: version.hash,
    spec: IntentSpecSchema.parse(JSON.parse(version.spec_json)),
    restatement: version.restatement,
    questions: QuestionsSchema.parse(JSON.parse(version.questions_json)),
    cause: version.cause,
    createdBy: version.created_by,
    createdAt: version.created_at,
  };
}

/**
 * Intents and their version history, always read within one organization.
 * Versions are append-only; a new version lands only on the head it was made
 * from, so concurrent edits cannot silently overwrite each other.
 */
export class IntentRepo {
  constructor(private readonly db: Database.Database) {}

  /** Store a new intent with its first version. */
  create(intent: { id: string; orgId: string; workspaceId: string; request: string; createdBy: string; createdAt: string }, first: NewIntentVersion): Intent {
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO intents (id, org_id, workspace_id, request, created_by, head_seq, confirmed_seq, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)`)
        .run(intent.id, intent.orgId, intent.workspaceId, intent.request, intent.createdBy, intent.createdAt, intent.createdAt);
      this.insertVersion(intent.id, 1, first);
    })();
    return this.requireInOrg(intent.id, intent.orgId);
  }

  /**
   * Append a version made from version `fromSeq`. Returns null, and changes
   * nothing, when the head has moved on since then.
   */
  appendVersion(id: string, orgId: string, fromSeq: number, version: NewIntentVersion): Intent | null {
    const appended = this.db.transaction(() => {
      const moved = this.db.prepare(`UPDATE intents SET head_seq = head_seq + 1, updated_at = ?
        WHERE id = ? AND org_id = ? AND head_seq = ?`).run(version.createdAt, id, orgId, fromSeq);
      if (moved.changes === 0) return false;
      this.insertVersion(id, fromSeq + 1, version);
      return true;
    })();
    return appended ? this.requireInOrg(id, orgId) : null;
  }

  /** Mark version `seq` confirmed if it is still the head. Returns null, and changes nothing, otherwise. */
  confirm(id: string, orgId: string, seq: number, at: string): Intent | null {
    const result = this.db.prepare(`UPDATE intents SET confirmed_seq = ?, updated_at = ?
      WHERE id = ? AND org_id = ? AND head_seq = ?`).run(seq, at, id, orgId, seq);
    return result.changes === 0 ? null : this.requireInOrg(id, orgId);
  }

  /** The organization's intent `id` with its head version, or null. */
  findByIdInOrg(id: string, orgId: string): Intent | null {
    const row = this.db.prepare('SELECT * FROM intents WHERE id = ? AND org_id = ?').get(id, orgId);
    return row === undefined ? null : this.withHead(IntentRowSchema.parse(row));
  }

  /** The organization's intents in one workspace, newest first. */
  listInWorkspace(orgId: string, workspaceId: string, limit: number): Intent[] {
    return this.db.prepare(`SELECT * FROM intents WHERE org_id = ? AND workspace_id = ?
      ORDER BY created_at DESC, id LIMIT ?`).all(orgId, workspaceId, limit)
      .map((row) => this.withHead(IntentRowSchema.parse(row)));
  }

  /** Every version of the organization's intent `id`, oldest first; empty when there is no such intent. */
  versionsInOrg(id: string, orgId: string): IntentVersion[] {
    return this.db.prepare(`SELECT v.* FROM intent_versions v JOIN intents i ON i.id = v.intent_id
      WHERE v.intent_id = ? AND i.org_id = ? ORDER BY v.seq`).all(id, orgId).map(toVersion);
  }

  /**
   * Store the plan for the version it names, replacing an earlier plan of
   * that version. The caller has checked the intent belongs to `orgId`.
   */
  savePlan(orgId: string, plan: IntentPlan, createdBy: string, createdAt: string): StoredIntentPlan {
    const stored = this.db.prepare(`INSERT INTO intent_plans (intent_id, seq, intent_hash, plan_json, created_by, created_at)
      SELECT v.intent_id, v.seq, ?, ?, ?, ? FROM intent_versions v JOIN intents i ON i.id = v.intent_id
      WHERE v.intent_id = ? AND v.seq = ? AND i.org_id = ? AND v.hash = ?
      ON CONFLICT (intent_id, seq) DO UPDATE SET intent_hash = excluded.intent_hash, plan_json = excluded.plan_json,
        created_by = excluded.created_by, created_at = excluded.created_at`)
      .run(plan.intentHash, canonicalJson(plan), createdBy, createdAt, plan.intentId, plan.intentSeq, orgId, plan.intentHash);
    if (stored.changes === 0) throw new Error(`intent ${plan.intentId} has no version ${plan.intentSeq} with the planned hash`);
    return { plan, createdBy, createdAt };
  }

  /** The plan of the organization's intent `id` for its newest planned version, or null. */
  latestPlanInOrg(id: string, orgId: string): StoredIntentPlan | null {
    const row = this.db.prepare(`SELECT p.plan_json, p.created_by, p.created_at FROM intent_plans p JOIN intents i ON i.id = p.intent_id
      WHERE p.intent_id = ? AND i.org_id = ? ORDER BY p.seq DESC LIMIT 1`).get(id, orgId);
    if (row === undefined) return null;
    const parsed = PlanRowSchema.parse(row);
    return { plan: IntentPlanSchema.parse(JSON.parse(parsed.plan_json)), createdBy: parsed.created_by, createdAt: parsed.created_at };
  }

  /** Record a build of the intent's plan for version `build.seq`, with its access requests pending. */
  recordBuild(build: NewIntentBuild): void {
    this.db.prepare(`INSERT INTO intent_builds (id, intent_id, seq, capability_version_id, dev_dataset_id, sealed_dataset_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(build.id, build.intentId, build.seq, build.capabilityVersionId, build.devDatasetId, build.sealedDatasetId, build.createdBy, build.createdAt);
    const grant = this.db.prepare(`INSERT INTO intent_grant_requests (id, build_id, resource, access, reason) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (build_id, resource, access) DO NOTHING`);
    for (const request of build.grants) grant.run(crypto.randomUUID(), build.id, request.resource, request.access, request.reason);
  }

  /**
   * The intent version the organization's manifest was built from, or null
   * when no intent build produced it. When builds of several versions share
   * the manifest, the newest build's version is the one it answers to.
   */
  intentOfManifestInOrg(manifestHash: string, orgId: string): { intentId: string; version: IntentVersion } | null {
    const row = this.db.prepare(`SELECT v.* FROM intent_builds b
      JOIN capability_versions cv ON cv.id = b.capability_version_id
      JOIN intents i ON i.id = b.intent_id
      JOIN intent_versions v ON v.intent_id = b.intent_id AND v.seq = b.seq
      WHERE cv.manifest_hash = ? AND i.org_id = ?
      ORDER BY ${NEWEST_BUILD_FIRST} LIMIT 1`).get(manifestHash, orgId);
    if (row === undefined) return null;
    const { intent_id: intentId } = z.object({ intent_id: z.string() }).parse(row);
    return { intentId, version: toVersion(row) };
  }

  /** Every build of the organization's intent `id`, newest first, with its access requests and releases. */
  buildsInOrg(id: string, orgId: string): IntentBuild[] {
    const rows = this.db.prepare(`SELECT b.id, b.seq, cv.capability_id, b.capability_version_id, cv.version, cv.manifest_hash,
        b.dev_dataset_id, b.sealed_dataset_id, b.created_by, b.created_at
      FROM intent_builds b JOIN intents i ON i.id = b.intent_id JOIN capability_versions cv ON cv.id = b.capability_version_id
      WHERE b.intent_id = ? AND i.org_id = ? ORDER BY ${NEWEST_BUILD_FIRST}`).all(id, orgId);
    const grants = this.db.prepare(`SELECT id, resource, access, reason, status, decided_by, decided_at, expires_at, max_calls, calls_used, data_ceiling FROM intent_grant_requests
      WHERE build_id = ? ORDER BY resource, access`);
    const releases = this.db.prepare(`SELECT r.id, r.environment, r.status FROM releases r
      WHERE r.capability_version_id = ? OR (r.capability_version_id IS NULL AND r.capability_id = ? AND r.capability_version = ?)
      ORDER BY r.created_at DESC, r.id`);
    return rows.map((raw) => {
      const row = BuildRowSchema.parse(raw);
      return {
        id: row.id,
        seq: row.seq,
        capabilityId: row.capability_id,
        capabilityVersionId: row.capability_version_id,
        version: row.version,
        manifestHash: row.manifest_hash,
        devDatasetId: row.dev_dataset_id,
        sealedDatasetId: row.sealed_dataset_id,
        createdBy: row.created_by,
        createdAt: row.created_at,
        grants: grants.all(row.id).map((grantRow) => {
          const g = GrantRowSchema.parse(grantRow);
          return { id: g.id, resource: g.resource, access: g.access, reason: g.reason, status: g.status, decidedBy: g.decided_by, decidedAt: g.decided_at, expiresAt: g.expires_at,
            maxCalls: g.max_calls, callsUsed: g.calls_used, dataCeiling: g.data_ceiling,
          };
        }),
        releases: releases.all(row.capability_version_id, row.capability_id, row.version).map((release) => ReleaseRowSchema.parse(release)),
      };
    });
  }

  /**
   * The organization's access requests, optionally only those of one status:
   * pending ones first, oldest build first, so the longest wait leads; then
   * decided ones, most recently decided first. At most `limit`.
   */
  accessRequestsInOrg(orgId: string, options: { status?: GrantStatus; limit: number }): AccessRequest[] {
    const rows = this.db.prepare(`SELECT g.id, g.resource, g.access, g.reason, g.status, g.decided_by, g.decided_at, g.expires_at, g.max_calls, g.calls_used, g.data_ceiling,
        b.intent_id, v.spec_json, b.id AS build_id, b.seq, cv.capability_id, cv.version, cv.manifest_hash, b.created_by, b.created_at, u.email AS decider_email
      FROM intent_grant_requests g
      JOIN intent_builds b ON b.id = g.build_id
      JOIN intents i ON i.id = b.intent_id
      JOIN intent_versions v ON v.intent_id = b.intent_id AND v.seq = b.seq
      JOIN capability_versions cv ON cv.id = b.capability_version_id
      LEFT JOIN users u ON u.id = g.decided_by
      WHERE i.org_id = ? AND (? IS NULL OR g.status = ?)
      ORDER BY g.status = 'pending' DESC, CASE WHEN g.status = 'pending' THEN b.created_at END ASC, g.decided_at DESC, g.resource, g.id
      LIMIT ?`).all(orgId, options.status ?? null, options.status ?? null, options.limit);
    return rows.map((raw) => {
      const row = AccessRequestRowSchema.parse(raw);
      return {
        id: row.id, resource: row.resource, access: row.access, reason: row.reason, status: row.status, decidedBy: row.decided_by, decidedAt: row.decided_at,
        expiresAt: row.expires_at, maxCalls: row.max_calls, callsUsed: row.calls_used, dataCeiling: row.data_ceiling,
        intentId: row.intent_id, intentGoal: IntentSpecSchema.parse(JSON.parse(row.spec_json)).goal, buildId: row.build_id, buildSeq: row.seq,
        capabilityId: row.capability_id, capabilityVersion: row.version, manifestHash: row.manifest_hash,
        requestedBy: row.created_by, requestedAt: row.created_at, deciderEmail: row.decider_email,
      };
    });
  }

  /**
   * Grant, until `expiresAt`, or deny a pending access request of one of the
   * organization's intent builds. Returns false, and changes nothing, when
   * there is no such pending request.
   */
  decideGrant(intentId: string, orgId: string, grantId: string, decision: GrantDecision, userId: string, at: string): boolean {
    const granted = decision.status === 'granted' ? decision : null;
    return this.db.prepare(`UPDATE intent_grant_requests SET status = ?, decided_by = ?, decided_at = ?, expires_at = ?, max_calls = ?, data_ceiling = ?
      WHERE id = ? AND status = 'pending' AND build_id IN (
        SELECT b.id FROM intent_builds b JOIN intents i ON i.id = b.intent_id WHERE b.intent_id = ? AND i.org_id = ?)`)
      .run(decision.status, userId, at, granted?.expiresAt ?? null, granted?.maxCalls ?? null, granted?.dataCeiling ?? null, grantId, intentId, orgId).changes === 1;
  }

  /**
   * Spend one call of the organization's grant `grantId`, as of `now`.
   * Returns false, and spends nothing, when the grant is not granted, has
   * expired, has no calls left, or is not the organization's.
   */
  spendGrantCallInOrg(grantId: string, orgId: string, now: string): boolean {
    return this.db.prepare(`UPDATE intent_grant_requests SET calls_used = calls_used + 1
      WHERE id = ? AND status = 'granted'
        AND (expires_at IS NULL OR expires_at > ?)
        AND (max_calls IS NULL OR calls_used < max_calls)
        AND build_id IN (SELECT b.id FROM intent_builds b JOIN intents i ON i.id = b.intent_id WHERE i.org_id = ?)`)
      .run(grantId, now, orgId).changes === 1;
  }

  /**
   * The catalog tools the newest build of the organization's manifest asked
   * to execute, as of `now`: granted, unexpired and with calls left, or
   * still pending. Null
   * when no intent built the manifest.
   */
  toolAccessOfManifestInOrg(manifestHash: string, orgId: string, now: string): ManifestToolAccess | null {
    const build = this.db.prepare(`SELECT b.id FROM intent_builds b
      JOIN capability_versions cv ON cv.id = b.capability_version_id
      JOIN intents i ON i.id = b.intent_id
      WHERE cv.manifest_hash = ? AND i.org_id = ?
      ORDER BY ${NEWEST_BUILD_FIRST} LIMIT 1`).get(manifestHash, orgId);
    if (build === undefined) return null;
    const { id } = z.object({ id: z.string() }).parse(build);
    const rows = z.array(z.object({
      id: z.string(), resource: z.string(), status: z.enum(['pending', 'granted', 'denied']), expires_at: z.string().nullable(),
      max_calls: z.number().int().nullable(), calls_used: z.number().int(), data_ceiling: z.enum(DATA_CLASSES).nullable(),
    })).parse(this.db.prepare(`SELECT id, resource, status, expires_at, max_calls, calls_used, data_ceiling FROM intent_grant_requests
        WHERE build_id = ? AND access = 'execute' ORDER BY resource`).all(id));
    const live = rows.filter((row) => row.status === 'granted'
      && (row.expires_at === null || row.expires_at > now)
      && (row.max_calls === null || row.calls_used < row.max_calls));
    return {
      granted: live.map((row) => row.resource),
      pending: rows.filter((row) => row.status === 'pending').map((row) => row.resource),
      limits: Object.fromEntries(live.map((row) => [row.resource, { grantId: row.id, dataCeiling: row.data_ceiling }])),
    };
  }

  private insertVersion(id: string, seq: number, version: NewIntentVersion): void {
    this.db.prepare(`INSERT INTO intent_versions (intent_id, seq, hash, spec_json, restatement, questions_json, cause, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, seq, version.hash, canonicalJson(version.spec), version.restatement, JSON.stringify(version.questions), version.cause, version.createdBy, version.createdAt);
  }

  private withHead(row: z.infer<typeof IntentRowSchema>): Intent {
    const head = this.db.prepare('SELECT * FROM intent_versions WHERE intent_id = ? AND seq = ?').get(row.id, row.head_seq);
    if (head === undefined) throw new Error(`intent ${row.id} has no version ${row.head_seq}`);
    return {
      id: row.id,
      orgId: row.org_id,
      workspaceId: row.workspace_id,
      request: row.request,
      createdBy: row.created_by,
      confirmedSeq: row.confirmed_seq,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      head: toVersion(head),
    };
  }

  private requireInOrg(id: string, orgId: string): Intent {
    const intent = this.findByIdInOrg(id, orgId);
    if (!intent) throw new Error(`intent ${id} vanished inside its own write`);
    return intent;
  }
}
