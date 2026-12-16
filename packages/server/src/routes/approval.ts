import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import type { ReleaseRepo } from '../repos/release.js';
import type { ManifestRepo } from '../repos/manifest.js';
import { NotFoundError, type User } from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import { requireOrganizationId, requireOrgMember } from '../middleware/org-context.js';
import type { MemberRoleLookup } from '../middleware/effective-role.js';
import { countingApprovers } from '../application/release-service.js';

const ReleaseVoteSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  comment: z.string().max(1000).optional().default(''),
});

const ApprovalQuerySchema = z.object({
  releaseId: z.string().min(1).max(200),
});
const ReleaseApprovalParamsSchema = z.object({ releaseId: z.string().trim().min(1).max(255) });

/** A stored maker-checker vote, as the manifest repository returns it. */
interface StoredApproval {
  userId: string;
  vote: string;
  comment: string;
  createdAt: string;
}

/** Where voters' display names are read, within one organization. */
export interface VoterNames {
  findByIdInOrg(id: string, organizationId: string): Pick<User, 'name'> | null;
}

/** Dependencies of the approval routes. */
export interface ApprovalRouteDeps {
  releaseRepo: ReleaseRepo;
  manifestRepo: ManifestRepo;
  voterRole: MemberRoleLookup;
  /** Records each release vote with its audit entry in one transaction. */
  audit: Pick<AuditChain, 'recordChange'>;
  /** Names each vote's voter, so the console shows people rather than user ids. */
  users: VoterNames;
}

/** `approvals` with each voter's display name, null for an id that names no member of the organization. */
function namedApprovals(approvals: readonly StoredApproval[], organizationId: string, users: VoterNames) {
  const names = new Map<string, string | null>();
  const nameOf = (userId: string): string | null => {
    if (!names.has(userId)) names.set(userId, users.findByIdInOrg(userId, organizationId)?.name ?? null);
    return names.get(userId) ?? null;
  };
  return approvals.map((approval) => ({ ...approval, voterName: nameOf(approval.userId) }));
}

/**
 * Register approval-related HTTP routes.
 *
 * The release approval API exposes:
 *   GET  /api/approvals?releaseId=<id>   → 200 { releaseId, approvals, ... }
 *   POST /api/releases/:releaseId/approvals   body { decision, comment? }
 *
 * The release-keyed POST forwards through to the manifest-maker-checker
 * flow (via the release's stored manifest hash) so approvals and
 * activations share the same governance gate. The vote is recorded as the
 * authenticated organization member; agent credentials cannot vote.
 * `distinctApprovers` counts only the approvers the release gate would accept now, looked up
 * through `voterRole`, so it never shows more approvals than activation honours. Each listed
 * vote carries `voterName`, and each release vote is written to the audit log under the release
 * (`release.vote.approve` or `release.vote.reject`) in the same transaction as the vote.
 */
export function registerApprovalRoutes(app: FastifyInstance, deps: ApprovalRouteDeps) {
  app.get('/api/approvals/pending', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const releases = deps.releaseRepo.findManyInOrg(organizationId, { page: 1, pageSize: 100, status: 'review' }).items;
    const approvals = releases.map((release) => {
      const manifestHash = deps.releaseRepo.computeManifestHash(release.manifest);
      return {
        releaseId: release.id,
        manifestHash,
        approvals: deps.manifestRepo.findApprovals(manifestHash, organizationId),
        updatedAt: release.createdAt,
      };
    });
    return reply.send({ approvals });
  });

  app.get('/api/approvals', async (request, reply) => {
    const parsed = parseQuery(reply, ApprovalQuerySchema, request.query);
    if (!parsed.ok) return;
    const { releaseId } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const release = deps.releaseRepo.findByIdInOrg(releaseId, organizationId);
    if (!release) return reply.send({ releaseId, distinctApprovers: 0, approvals: [] });
    const manifestHash = deps.releaseRepo.computeManifestHash(release.manifest);
    const approvals = deps.manifestRepo.findApprovals(manifestHash, organizationId);
    return reply.send({
      releaseId,
      manifestHash,
      distinctApprovers: countingApprovers(approvals, organizationId, deps.voterRole).length,
      approvals: namedApprovals(approvals, organizationId, deps.users),
    });
  });

  app.post('/api/releases/:releaseId/approvals', async (request, reply) => {
    const parsedParams = parseParams(reply, ReleaseApprovalParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { releaseId } = parsedParams.data;
    // A maker-checker vote is cast by an authenticated member, never by an
    // agent credential or an anonymous fallback identity.
    const voter = requireOrgMember(request, reply);
    if (!voter) return;
    const organizationId = voter.orgId;
    const parsed = parseBody(reply, ReleaseVoteSchema, request.body);
    if (!parsed.ok) return;

    const release = deps.releaseRepo.findByIdInOrg(releaseId, organizationId);
    if (!release) throw new NotFoundError('release', releaseId);

    const manifestHash = deps.releaseRepo.computeManifestHash(release.manifest);
    const manifest = deps.manifestRepo.findByHashInOrg(manifestHash, organizationId);
    if (!manifest) {
      return reply.code(409).send({
        error: {
          code: 'MANIFEST_NOT_REGISTERED',
          message: 'release manifest is not in manifest_dag; re-create the release',
        },
      });
    }

    const { decision, comment } = parsed.data;
    // The vote and its audit entry commit together, so the release's audit tab lists every vote that counts.
    deps.audit.recordChange(
      () => deps.manifestRepo.upsertApproval(manifestHash, organizationId, voter.userId, decision, comment),
      () => ({
        userId: voter.userId,
        action: `release.vote.${decision}`,
        resource: 'release',
        details: JSON.stringify({ releaseId: release.id, manifestHash, decision, comment }),
        resourceKind: 'release',
        resourceId: release.id,
        organizationId,
      }),
    );
    const approvals = deps.manifestRepo.findApprovals(manifestHash, organizationId);
    return reply.code(201).send({
      releaseId,
      decision,
      comment,
      distinctApprovers: countingApprovers(approvals, organizationId, deps.voterRole).length,
      approvals: namedApprovals(approvals, organizationId, deps.users),
    });
  });
}
