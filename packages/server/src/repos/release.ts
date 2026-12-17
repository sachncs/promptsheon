import { DEFAULT_CANARY_LIVE_SAMPLE_RATE, type Release } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Paginated } from './base.js';
import { computeManifestHashFromJson } from './manifest.js';

const ReleaseRowSchema = z.object({
  id: z.string(),
  capability_id: z.string(),
  capability_version: z.number().int().positive(),
  capability_version_id: z.string().nullable(),
  manifest: z.string(),
  environment: z.enum(['dev', 'staging', 'prod']),
  status: z.enum(['draft', 'review', 'approved', 'canary', 'active', 'rolled_back']),
  approved_by: z.string(),
  replaces_release_id: z.string().nullable(),
  created_at: z.string(),
  created_by: z.string(),
  activated_at: z.string().nullable(),
  canary_percent: z.number().int().min(0).max(100),
  release_signature: z.string().nullable(),
  signed_key_id: z.string().nullable(),
  signed_at: z.string().nullable(),
  promotion_proposal_id: z.string().nullable().optional(),
  canary_window_seconds: z.number().int().positive().nullable().optional(),
  canary_segment_expr: z.string().nullable().optional(),
  canary_live_sample_rate: z.number().min(0).max(1).nullable().optional(),
});

function toRelease(row: unknown): Release {
  const value = ReleaseRowSchema.parse(row);
  return {
    id: value.id,
    capabilityId: value.capability_id,
    capabilityVersion: value.capability_version,
    capabilityVersionId: value.capability_version_id,
    manifest: value.manifest,
    environment: value.environment,
    status: value.status,
    approvedBy: value.approved_by,
    replacesReleaseId: value.replaces_release_id,
    createdAt: value.created_at,
    createdBy: value.created_by,
    activatedAt: value.activated_at,
    canaryPercent: value.canary_percent,
    signature: value.release_signature,
    signedKeyId: value.signed_key_id,
    signedAt: value.signed_at,
    promotionProposalId: value.promotion_proposal_id ?? null,
    canaryWindowSeconds: value.canary_window_seconds ?? null,
    canarySegmentExpr: value.canary_segment_expr ?? null,
    canaryLiveSampleRate: value.canary_live_sample_rate ?? null,
  };
}

/** A canary a request may be routed to, with the hash of the manifest it runs. */
export interface RoutableCanary {
  id: string;
  canaryPercent: number;
  capabilityVersionId: string | null;
  /** The canary rule's segment expression; null targets every request. */
  segmentExpr: string | null;
  /** The share of its live runs, and of its stable release's runs in its segment, scored for the live-traffic comparison. */
  liveSampleRate: number;
  manifestHash: string;
}

/** Who performed a rollback and why; recorded as `release_transitions` rows. */
export interface RollbackTransitionContext {
  /** Must reference an existing `users.id` (the seeded `api` actor for automation). */
  actorId: string;
  reason: string;
}

/** SQLite repository for the `releases` table, using prepared statements. */
export class ReleaseRepo {
  constructor(private readonly db: Database.Database) {}

  findByCapabilityId(capabilityId: string): Release[] {
    return this.db.prepare('SELECT * FROM releases WHERE capability_id = ?')
      .all(capabilityId)
      .map(toRelease);
  }

  findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Release[] {
    return this.db.prepare(
      `SELECT r.* FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.capability_id = ? AND w.org_id = ?
       ORDER BY r.created_at DESC`,
    ).all(capabilityId, organizationId)
      .map(toRelease);
  }

  /** A page of the organization's releases, newest first, optionally of one status and one workspace. */
  findManyInOrg(
    organizationId: string,
    opts: { page: number; pageSize: number; status?: string | undefined; workspaceId?: string | undefined },
  ): Paginated<Release> {
    const joins = `
      FROM releases r
      JOIN capabilities c ON c.id = r.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE w.org_id = ?${opts.status ? ' AND r.status = ?' : ''}${opts.workspaceId ? ' AND w.id = ?' : ''}`;
    const params = [organizationId, opts.status, opts.workspaceId].filter((value): value is string => Boolean(value));
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.db.prepare(`SELECT COUNT(*) AS count ${joins}`).get(...params),
    ).count;
    const rows = this.db.prepare(
      `SELECT r.* ${joins} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, opts.pageSize, (opts.page - 1) * opts.pageSize);
    return { items: rows.map(toRelease), total };
  }

  findByIdInOrg(id: string, organizationId: string): Release | null {
    const row = this.db
      .prepare(
        `SELECT r.*
         FROM releases r
         JOIN capabilities c ON c.id = r.capability_id
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE r.id = ? AND w.org_id = ?`,
      )
      .get(id, organizationId);
    return row ? toRelease(row) : null;
  }

  findByPromotionProposalInOrg(proposalId: string, organizationId: string): Release | null {
    const row = this.db.prepare(
      `SELECT r.*
       FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.promotion_proposal_id = ? AND w.org_id = ?`,
    ).get(proposalId, organizationId);
    return row ? toRelease(row) : null;
  }

  /**
   * Creates a draft release of one of the organization's capabilities. A
   * named `capabilityVersionId` must be that capability's version numbered
   * `capabilityVersion`: the red team attacks the version a candidate names,
   * so a foreign or mismatched id would test some other agent, or nothing.
   * Null when the capability or the version is not as required.
   */
  createInOrg(
    data: { capabilityId: string; capabilityVersion: number; capabilityVersionId: string | null; manifest: string; environment: string; createdBy?: string; canaryPercent?: number; promotionProposalId?: string | undefined },
    organizationId: string,
  ): Release | null {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO releases (id, capability_id, capability_version, capability_version_id, manifest, environment, status, created_by, canary_percent, created_at, updated_at, promotion_proposal_id)
      SELECT ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM capabilities c
        JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = ? AND w.org_id = ?
      )
      AND (? IS NULL OR EXISTS (
        SELECT 1 FROM capability_versions v WHERE v.id = ? AND v.capability_id = ? AND v.version = ?
      ))
    `).run(
      id, data.capabilityId, data.capabilityVersion, data.capabilityVersionId,
      data.manifest, data.environment, data.createdBy ?? '', data.canaryPercent ?? 0,
      now, now, data.promotionProposalId ?? null, data.capabilityId, organizationId,
      data.capabilityVersionId, data.capabilityVersionId, data.capabilityId, data.capabilityVersion,
    );
    if (result.changes === 0) return null;
    return this.findByIdInOrg(id, organizationId);
  }

  attachSignatureInOrg(input: {
    releaseId: string;
    organizationId: string;
    signature: string;
    signedKeyId: string;
    signedAt: string;
  }): Release | null {
    const result = this.db.prepare(
      `UPDATE releases SET release_signature = ?, signed_key_id = ?, signed_at = ?, updated_at = ?
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE c.id = releases.capability_id AND w.org_id = ?
       )`,
    ).run(input.signature, input.signedKeyId, input.signedAt, new Date().toISOString(), input.releaseId, input.organizationId);
    return result.changes > 0 ? this.findByIdInOrg(input.releaseId, input.organizationId) : null;
  }

  findActive(capabilityId: string, environment: string): Release | null {
    const row = this.db.prepare("SELECT * FROM releases WHERE capability_id = ? AND environment = ? AND status = 'active'")
      .get(capabilityId, environment);
    return row ? toRelease(row) : null;
  }

  findByCapabilityAndEnv(capabilityId: string, environment: string): Release[] {
    return this.db.prepare('SELECT * FROM releases WHERE capability_id = ? AND environment = ?')
      .all(capabilityId, environment)
      .map(toRelease);
  }

  create(data: { capabilityId: string; capabilityVersion: number; capabilityVersionId: string | null; manifest: string; environment: string; createdBy?: string; canaryPercent?: number }): Release {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO releases (id, capability_id, capability_version, capability_version_id, manifest, environment, status, created_by, canary_percent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, data.capabilityId, data.capabilityVersion, data.capabilityVersionId, data.manifest, data.environment, 'draft', data.createdBy ?? '', data.canaryPercent ?? 0, now, now);
    return {
      id, capabilityId: data.capabilityId, capabilityVersion: data.capabilityVersion,
      capabilityVersionId: data.capabilityVersionId, manifest: data.manifest,
      environment: data.environment as Release['environment'], status: 'draft', createdBy: data.createdBy ?? '',
      approvedBy: '', canaryPercent: data.canaryPercent ?? 0, createdAt: now,
      canaryWindowSeconds: null, canarySegmentExpr: null, canaryLiveSampleRate: null,
      replacesReleaseId: null, activatedAt: null,
      signature: null, signedKeyId: null, signedAt: null,
    };
  }

  updateStatusInOrg(id: string, organizationId: string, status: Release['status']): Release | null {
    const existing = this.findByIdInOrg(id, organizationId);
    if (!existing) return null;
    this.db.prepare(`
      UPDATE releases SET status = ?, updated_at = ?
      WHERE id = ? AND EXISTS (
        SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = releases.capability_id AND w.org_id = ?
      )
    `).run(status, new Date().toISOString(), id, organizationId);
    return { ...existing, status };
  }

  updateStatusInOrgIfCurrent(id: string, organizationId: string, expected: Release['status'], status: Release['status']): Release | null {
    const result = this.db.prepare(`
      UPDATE releases SET status = ?, updated_at = ?
      WHERE id = ? AND status = ? AND EXISTS (
        SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = releases.capability_id AND w.org_id = ?
      )
    `).run(status, new Date().toISOString(), id, expected, organizationId);
    return result.changes > 0 ? this.findByIdInOrg(id, organizationId) : null;
  }

  /** Promote a canary while retiring its active peer without violating the active-release constraint. */
  promoteCanaryAtomicallyInOrg(
    canaryId: string,
    organizationId: string,
  ): { activated: Release; retired: Release | null } | null {
    const canary = this.findByIdInOrg(canaryId, organizationId);
    if (!canary || canary.status !== 'canary') return null;
    const active = this.findActivePeerInOrg(canary, organizationId);
    let result: { activated: Release; retired: Release | null } | null = null;
    this.db.transaction(() => {
      const now = new Date().toISOString();
      let retired: Release | null = null;
      if (active) {
        const retiredUpdate = this.db.prepare(
          "UPDATE releases SET status = 'rolled_back', updated_at = ? WHERE id = ? AND status = 'active'",
        ).run(now, active.id);
        if (retiredUpdate.changes !== 1) throw new Error('active release changed before canary promotion');
        retired = { ...active, status: 'rolled_back' };
      }
      const activatedUpdate = this.db.prepare(
        "UPDATE releases SET status = 'active', canary_percent = 0, activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ? AND status = 'canary'",
      ).run(now, now, canaryId);
      if (activatedUpdate.changes !== 1) throw new Error('canary release changed before promotion');
      result = { activated: { ...canary, status: 'active', canaryPercent: 0, activatedAt: canary.activatedAt ?? now }, retired };
    })();
    return result;
  }

  /**
   * Roll `currentId` back and reactivate `targetId` in one transaction,
   * scoped to the organization.
   *
   * The rolled-back release also loses its canary traffic share. When
   * `transition` is given, the state changes are recorded in
   * `release_transitions` inside the same transaction, so history can never
   * disagree with state. A target that is already active needs no row.
   */
  rollbackAtomicallyInOrg(
    currentId: string,
    targetId: string,
    organizationId: string,
    transition?: RollbackTransitionContext,
  ): { rolledBack: Release; reactivated: Release } | null {
    const current = this.findByIdInOrg(currentId, organizationId);
    const target = this.findByIdInOrg(targetId, organizationId);
    if (!current || !target || currentId === targetId) return null;
    let result: { rolledBack: Release; reactivated: Release } | null = null;
    this.db.transaction(() => {
      const now = new Date().toISOString();
      const currentUpdate = this.db.prepare("UPDATE releases SET status = 'rolled_back', canary_percent = 0, updated_at = ? WHERE id = ? AND status IN ('canary', 'active')").run(now, currentId);
      if (currentUpdate.changes !== 1) throw new Error('current release changed before rollback');
      const targetUpdate = this.db.prepare("UPDATE releases SET status = 'active', updated_at = ? WHERE id = ? AND status IN ('active', 'rolled_back')").run(now, targetId);
      if (targetUpdate.changes !== 1) throw new Error('rollback target changed before rollback');
      if (transition) {
        this.recordTransition(current, 'rolled_back', transition, now);
        if (target.status !== 'active') this.recordTransition(target, 'active', transition, now);
      }
      result = {
        rolledBack: { ...current, status: 'rolled_back', canaryPercent: 0 },
        reactivated: { ...target, status: 'active' },
      };
    })();
    return result;
  }

  /**
   * Take a canary out of service when no active release exists to fall back
   * to. Only a canary is eligible: rolling back the sole active release would
   * leave the environment with nothing to serve. Returns null when the release
   * is not a canary in this organization or changed concurrently.
   */
  cutCanaryInOrg(releaseId: string, organizationId: string, transition?: RollbackTransitionContext): Release | null {
    const canary = this.findByIdInOrg(releaseId, organizationId);
    if (!canary || canary.status !== 'canary') return null;
    let result: Release | null = null;
    this.db.transaction(() => {
      const now = new Date().toISOString();
      const update = this.db.prepare("UPDATE releases SET status = 'rolled_back', canary_percent = 0, updated_at = ? WHERE id = ? AND status = 'canary'").run(now, releaseId);
      if (update.changes !== 1) throw new Error('canary release changed before it was cut');
      if (transition) this.recordTransition(canary, 'rolled_back', transition, now);
      result = { ...canary, status: 'rolled_back', canaryPercent: 0 };
    })();
    return result;
  }

  private recordTransition(release: Release, toStatus: Release['status'], context: RollbackTransitionContext, createdAt: string): void {
    this.appendTransition({
      id: crypto.randomUUID(),
      releaseId: release.id,
      fromStatus: release.status,
      toStatus,
      actorId: context.actorId,
      reason: context.reason,
      createdAt,
    });
  }

  /**
   * Compute the deterministic manifest_hash for a stored release.manifest
   * blob. Used by the activation gate to look up approval state.
   */
  computeManifestHash(manifestJson: string): string {
    return computeManifestHashFromJson(manifestJson);
  }

  findActiveByCapabilityAndEnv(capabilityId: string, environment: string): Release[] {
    return this.db.prepare(
      "SELECT * FROM releases WHERE capability_id = ? AND environment = ? AND status = 'active'",
    ).all(capabilityId, environment).map(toRelease);
  }

  findActiveByManifestHashInOrg(manifestHash: string, organizationId: string): Release[] {
    return this.db.prepare(
      `SELECT r.* FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.status = 'active' AND w.org_id = ?`,
    ).all(organizationId)
      .map(toRelease)
      .filter((release) => {
        try {
          return this.computeManifestHash(release.manifest) === manifestHash;
        } catch {
          return false;
        }
      });
  }

  /** Find the most recent rolled-back release for a capability and environment. */
  findPreviousActive(capabilityId: string, environment: string, currentVersion: number): Release | null {
    const row = this.db.prepare(
      "SELECT * FROM releases WHERE capability_id = ? AND environment = ? AND status = 'rolled_back' AND capability_version < ? ORDER BY capability_version DESC LIMIT 1",
    ).get(capabilityId, environment, currentVersion);
    return row ? toRelease(row) : null;
  }

  findPreviousActiveInOrg(capabilityId: string, environment: string, currentVersion: number, organizationId: string): Release | null {
    const row = this.db.prepare(
      `SELECT r.* FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.capability_id = ? AND r.environment = ?
         AND r.status = 'rolled_back'
         AND r.capability_version < ? AND w.org_id = ?
       ORDER BY r.capability_version DESC LIMIT 1`,
    ).get(capabilityId, environment, currentVersion, organizationId);
    return row ? toRelease(row) : null;
  }

  /**
   * Return the current active peer used as the deterministic rollback target:
   * the newest, with releases created in the same millisecond ordered by
   * insertion (`rowid`), since their ids are random.
   */
  findActivePeerInOrg(current: Release, organizationId: string): Release | null {
    const row = this.db.prepare(
      `SELECT r.* FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.capability_id = ? AND r.environment = ? AND r.status = 'active'
         AND r.id <> ? AND w.org_id = ?
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
    ).get(current.capabilityId, current.environment, current.id, organizationId);
    return row ? toRelease(row) : null;
  }

  /**
   * The organization's canaries of the same capability and environment as release `stableId`,
   * oldest first, each with the hash of its manifest: the releases a request routed to the stable
   * release may be diverted to under their canary rules. A canary whose manifest does not hash is
   * left out, since it could not be run.
   */
  findCanariesOfReleaseInOrg(stableId: string, organizationId: string): RoutableCanary[] {
    const canaries = this.db.prepare(
      `SELECT r.* FROM releases r
       JOIN releases s ON s.capability_id = r.capability_id AND s.environment = r.environment
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE s.id = ? AND r.status = 'canary' AND w.org_id = ?
       ORDER BY r.created_at ASC, r.rowid ASC`,
    ).all(stableId, organizationId).map(toRelease);
    return canaries.flatMap((canary) => {
      let manifestHash: string;
      try {
        manifestHash = this.computeManifestHash(canary.manifest);
      } catch {
        return [];
      }
      return [{
        id: canary.id,
        canaryPercent: canary.canaryPercent,
        capabilityVersionId: canary.capabilityVersionId,
        segmentExpr: canary.canarySegmentExpr ?? null,
        liveSampleRate: canary.canaryLiveSampleRate ?? DEFAULT_CANARY_LIVE_SAMPLE_RATE,
        manifestHash,
      }];
    });
  }

  listCanaryReleases(): Array<{ releaseId: string; organizationId: string }> {
    const rows = this.db.prepare(
      `SELECT r.id AS release_id, w.org_id AS organization_id
       FROM releases r
       JOIN capabilities c ON c.id = r.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE r.status = 'canary' ORDER BY r.created_at ASC`,
    ).all() as Array<{ release_id: string; organization_id: string }>;
    return rows.map((row) => ({ releaseId: row.release_id, organizationId: row.organization_id }));
  }

  /**
   * Move a canary's traffic share from `expectedPercent` to `percent` and log the change as a
   * canary-to-canary transition in one transaction. Returns null when the release is not a canary
   * in this organization or its share is no longer `expectedPercent`, so concurrent changes win.
   */
  raiseCanaryPercentInOrg(
    id: string,
    organizationId: string,
    expectedPercent: number,
    percent: number,
    transition: { actorId: string; reason: string },
  ): Release | null {
    let result: Release | null = null;
    this.db.transaction(() => {
      const existing = this.findByIdInOrg(id, organizationId);
      if (!existing || existing.status !== 'canary' || existing.canaryPercent !== expectedPercent) return;
      const now = new Date().toISOString();
      const update = this.db.prepare(
        "UPDATE releases SET canary_percent = ?, updated_at = ? WHERE id = ? AND status = 'canary' AND canary_percent = ?",
      ).run(percent, now, id, expectedPercent);
      if (update.changes !== 1) return;
      this.appendTransition({
        id: crypto.randomUUID(),
        releaseId: id,
        fromStatus: 'canary',
        toStatus: 'canary',
        actorId: transition.actorId,
        reason: transition.reason,
        createdAt: now,
      });
      result = { ...existing, canaryPercent: percent };
    })();
    return result;
  }

  /**
   * Sets the traffic share of the organization's release, or returns null and changes nothing when
   * the release is not the organization's or is not canary or active at the time of the write.
   */
  updateCanaryPercentInOrg(id: string, organizationId: string, percent: number): Release | null {
    const existing = this.findByIdInOrg(id, organizationId);
    if (!existing || (existing.status !== 'canary' && existing.status !== 'active')) return null;
    this.db.prepare(`
      UPDATE releases SET canary_percent = ?, updated_at = ?
      WHERE id = ? AND EXISTS (
        SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = releases.capability_id AND w.org_id = ?
      )
        AND status IN ('canary', 'active')
    `).run(percent, new Date().toISOString(), id, organizationId);
    return { ...existing, canaryPercent: percent };
  }

  /**
   * Replaces the canary rule of the organization's release: its traffic share, evaluation window,
   * segment expression and live sample rate (null clears any of the last three). Returns null and changes nothing when the release
   * is not the organization's or is not canary or active at the time of the write. The segment's
   * source must already have been validated with `parseCanarySegment`.
   */
  updateCanaryRuleInOrg(
    id: string,
    organizationId: string,
    rule: { percent: number; windowSeconds: number | null; segmentExpr: string | null; liveSampleRate: number | null },
  ): Release | null {
    const update = this.db.prepare(`
      UPDATE releases SET canary_percent = ?, canary_window_seconds = ?, canary_segment_expr = ?, canary_live_sample_rate = ?, updated_at = ?
      WHERE id = ? AND status IN ('canary', 'active') AND EXISTS (
        SELECT 1 FROM capabilities c JOIN projects p ON p.id = c.project_id
        JOIN workspaces w ON w.id = p.workspace_id
        WHERE c.id = releases.capability_id AND w.org_id = ?
      )
    `).run(rule.percent, rule.windowSeconds, rule.segmentExpr, rule.liveSampleRate, new Date().toISOString(), id, organizationId);
    return update.changes === 1 ? this.findByIdInOrg(id, organizationId) : null;
  }

  /** The actor of the release's creation transition (the one from no status), or null when none is recorded. */
  creationActorOf(releaseId: string): string | null {
    const row = this.db
      .prepare('SELECT actor_id FROM release_transitions WHERE release_id = ? AND from_status IS NULL ORDER BY created_at ASC LIMIT 1')
      .get(releaseId) as { actor_id: string } | undefined;
    return row?.actor_id || null;
  }

  listTransitions(releaseId: string): Array<{
    id: string;
    releaseId: string;
    fromStatus: string | null;
    toStatus: string;
    actorId: string;
    reason: string | null;
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        'SELECT * FROM release_transitions WHERE release_id = ? ORDER BY created_at ASC',
      )
      .all(releaseId) as Array<{
        id: string;
        release_id: string;
        from_status: string | null;
        to_status: string;
        actor_id: string;
        reason: string | null;
        created_at: string;
      }>;
    return rows.map((r) => ({
      id: r.id,
      releaseId: r.release_id,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      actorId: r.actor_id,
      reason: r.reason,
      createdAt: r.created_at,
    }));
  }

  appendTransition(row: {
    id: string;
    releaseId: string;
    fromStatus: string | null;
    toStatus: string;
    actorId: string;
    reason: string | null;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO release_transitions (id, release_id, from_status, to_status, actor_id, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.releaseId, row.fromStatus, row.toStatus, row.actorId, row.reason, row.createdAt);
  }
}
