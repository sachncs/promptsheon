import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import type { ReleaseRepo } from '../repos/release.js';
import type { ManifestRepo } from '../repos/manifest.js';
import { NotFoundError } from '@promptsheon/shared';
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
 * through `voterRole`, so it never shows more approvals than activation honours.
 */
export function registerApprovalRoutes(
  app: FastifyInstance,
  deps: { releaseRepo: ReleaseRepo; manifestRepo: ManifestRepo; voterRole: MemberRoleLookup },
) {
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
      approvals,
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

    deps.manifestRepo.upsertApproval(manifestHash, organizationId, voter.userId, parsed.data.decision, parsed.data.comment);
    const approvals = deps.manifestRepo.findApprovals(manifestHash, organizationId);
    return reply.code(201).send({
      releaseId,
      decision: parsed.data.decision,
      comment: parsed.data.comment,
      distinctApprovers: countingApprovers(approvals, organizationId, deps.voterRole).length,
      approvals,
    });
  });
}
