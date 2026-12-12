import { ManifestSchema, type MutationProposal, type Release } from '@promptsheon/shared';
import { z } from 'zod';
import type { CasStore } from '@promptsheon/shared';
import { computeManifestHashFromJson, type ManifestRepo } from '../repos/manifest.js';
import type { MutationProposalRepo } from '../repos/mutation-proposal.js';
import type { ReleaseRepo } from '../repos/release.js';

/**
 * Raised when a mutation proposal cannot be promoted, for example because its evaluation or
 * approval requirement is unmet.
 */
export class MutationPromotionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MutationPromotionError';
  }
}

/** A promoted proposal together with the release created from it. */
export interface MutationPromotionResult {
  proposal: MutationProposal;
  release: Release;
}

/** Materialises an approved immutable candidate as a draft release only. */
export class MutationPromotionService {
  private readonly promotionLocks = new Map<string, Promise<MutationPromotionResult>>();

  constructor(
    private readonly proposals: MutationProposalRepo,
    private readonly cas: CasStore,
    private readonly manifests: Pick<ManifestRepo, 'registerFromRaw'>,
    private readonly releases: ReleaseRepo,
  ) {}

  async validate(input: { proposalId: string; organizationId: string }): Promise<MutationProposal> {
    const proposal = this.proposals.findInOrg(input.proposalId, input.organizationId);
    if (!proposal) throw new MutationPromotionError('mutation proposal not found');
    if (proposal.status === 'validated') return proposal;
    if (proposal.status !== 'proposed') throw new MutationPromotionError('only proposed mutations can be validated');
    if (!proposal.candidateHash) throw new MutationPromotionError('mutation proposal has no candidate manifest');

    await this.readCandidate(proposal.candidateHash);
    const validated = this.proposals.markValidated(input.proposalId, input.organizationId);
    if (!validated) throw new MutationPromotionError('mutation proposal could not be marked as validated');
    return validated;
  }

  async promote(input: {
    proposalId: string;
    organizationId: string;
    actorId: string;
    environment: 'dev' | 'staging' | 'prod';
  }): Promise<MutationPromotionResult> {
    const lockKey = `${input.organizationId}:${input.proposalId}`;
    const active = this.promotionLocks.get(lockKey);
    if (active) return active;

    const operation = this.promoteOnce(input);
    this.promotionLocks.set(lockKey, operation);
    try {
      return await operation;
    } finally {
      if (this.promotionLocks.get(lockKey) === operation) this.promotionLocks.delete(lockKey);
    }
  }

  private async promoteOnce(input: {
    proposalId: string;
    organizationId: string;
    actorId: string;
    environment: 'dev' | 'staging' | 'prod';
  }): Promise<MutationPromotionResult> {
    const proposal = this.proposals.findInOrg(input.proposalId, input.organizationId);
    if (!proposal) throw new MutationPromotionError('mutation proposal not found');
    if (proposal.status !== 'approved') throw new MutationPromotionError('mutation proposal must be approved before promotion');
    if (proposal.promotedReleaseId) {
      const release = this.releases.findByIdInOrg(proposal.promotedReleaseId, input.organizationId);
      if (release) return { proposal, release };
      throw new MutationPromotionError('proposal references a missing promoted release');
    }
    if (!proposal.candidateHash) throw new MutationPromotionError('mutation proposal has no candidate manifest');

    const existingPromotion = this.releases.findByPromotionProposalInOrg(input.proposalId, input.organizationId);
    if (existingPromotion) {
      const updated = this.proposals.markPromoted(input.proposalId, input.organizationId, existingPromotion.id);
      if (!updated) throw new MutationPromotionError('mutation proposal could not be marked as promoted');
      return { proposal: updated, release: existingPromotion };
    }

    const candidate = await this.readCandidate(proposal.candidateHash);
    const { manifestJson, capabilityId, manifest } = candidate;
    this.assertBaseNotSuperseded(proposal, capabilityId, input.organizationId, input.environment);

    let release: Release | null;
    try {
      release = this.releases.createInOrg({
        capabilityId,
        capabilityVersion: manifest.version,
        capabilityVersionId: null,
        manifest: manifestJson,
        environment: input.environment,
        createdBy: input.actorId,
        promotionProposalId: input.proposalId,
      }, input.organizationId);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('UNIQUE constraint failed: releases.promotion_proposal_id')) throw error;
      release = this.releases.findByPromotionProposalInOrg(input.proposalId, input.organizationId);
    }
    if (!release) throw new MutationPromotionError('candidate capability is not visible in the organization');
    // Registered only once the release proves the capability is the organization's, under the
    // manifest's content hash: the identity people vote on, sign and the release gate checks. The
    // candidate hash is its storage address, which the release approval route never looks up.
    this.manifests.registerFromRaw({
      organizationId: input.organizationId,
      capabilityId,
      version: manifest.version,
      manifestHash: computeManifestHashFromJson(manifestJson),
      manifestJson,
      goal: typeof manifest.metadata['goal'] === 'string' ? manifest.metadata['goal'] : undefined,
      createdBy: input.actorId,
    });
    const updated = this.proposals.markPromoted(input.proposalId, input.organizationId, release.id);
    if (!updated) throw new MutationPromotionError('mutation proposal could not be marked as promoted');
    return { proposal: updated, release };
  }

  /**
   * Refuses a proposal whose base was replaced after it was made. The
   * candidate is the proposal's source plus its change, so promoting it over
   * a release activated since then would silently revert that release's
   * changes. A release that was already active when the proposal was made is
   * not a conflict: promoting across environments starts from another base.
   */
  private assertBaseNotSuperseded(proposal: MutationProposal, capabilityId: string, organizationId: string, environment: string): void {
    const superseding = this.releases.findByCapabilityIdInOrg(capabilityId, organizationId).find((release) =>
      release.status === 'active' &&
      release.environment === environment &&
      (release.activatedAt ?? release.createdAt) > proposal.createdAt &&
      manifestHashOf(release) !== proposal.sourceHash);
    if (superseding) {
      throw new MutationPromotionError(
        `release ${superseding.id} became active in ${environment} after this proposal was made and is not its base; propose the change again against it`,
      );
    }
  }

  private async readCandidate(candidateHash: string): Promise<{
    manifestJson: string;
    capabilityId: string;
    manifest: z.infer<typeof ManifestSchema>;
  }> {
    const read = await readCasManifest(this.cas, candidateHash);
    if (!read.ok) throw new MutationPromotionError(`candidate ${read.reason}`);
    const capabilityId = read.manifest.metadata['capabilityId'];
    if (typeof capabilityId !== 'string' || capabilityId.length === 0) {
      throw new MutationPromotionError('candidate manifest is missing metadata.capabilityId');
    }
    return { manifestJson: read.manifestJson, capabilityId, manifest: read.manifest };
  }
}

/** A manifest read from content-addressed storage, or why it could not be. */
export type CasManifestRead =
  | { ok: true; manifestJson: string; manifest: z.infer<typeof ManifestSchema> }
  | { ok: false; reason: string };

/** Reads and validates the manifest stored as a blob under `hash`. */
export async function readCasManifest(cas: Pick<CasStore, 'readObject'>, hash: string): Promise<CasManifestRead> {
  let object;
  try {
    object = await cas.readObject(hash);
  } catch {
    return { ok: false, reason: 'manifest could not be read from content-addressed storage' };
  }
  if (object.type !== 'blob') return { ok: false, reason: 'manifest is not a blob' };
  const manifestJson = decodeBlob(object.data);
  if (!manifestJson) return { ok: false, reason: 'manifest blob is malformed' };
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestJson);
  } catch {
    return { ok: false, reason: 'manifest is not valid JSON' };
  }
  const parsed = ManifestSchema.safeParse(rawManifest);
  if (!parsed.success) return { ok: false, reason: 'manifest failed validation' };
  return { ok: true, manifestJson, manifest: parsed.data };
}

function decodeBlob(data: unknown): string | null {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (!data || typeof data !== 'object') return null;
  const record = Object.fromEntries(Object.entries(data));
  const bytes = record['data'];
  if (record['type'] !== 'Buffer' || !Array.isArray(bytes) || !bytes.every((byte) => typeof byte === 'number')) return null;
  return Buffer.from(bytes).toString('utf8');
}

/** The manifest hash of a release, or null when its stored manifest no longer parses. */
function manifestHashOf(release: Release): string | null {
  try {
    return computeManifestHashFromJson(release.manifest);
  } catch {
    return null;
  }
}
