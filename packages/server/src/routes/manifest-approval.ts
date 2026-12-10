import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NotFoundError, type Manifest } from '@promptsheon/shared';
import type { ManifestApprovalService } from '../application/manifest-approval-service.js';
import type { OrgContext } from '../middleware/org-context.js';
import { parseBody, parseParams } from './validate.js';

const HashParamsSchema = z.object({
  hash: z.string().trim().min(1).max(255),
});

/**
 * A vote carries only its comment. The voter is the authenticated user; a
 * body naming a user is rejected rather than ignored so an attempt to vote as
 * someone else fails loudly.
 */
const ManifestVoteSchema = z.object({
  comment: z.string().max(1000).optional().default(''),
}).strict();

/** Organization-scoped manifest lookup used to keep votes inside the owning organization. */
export interface ManifestOrgLookup {
  findByHashInOrg(hash: string, organizationId: string): Manifest | null;
}

/** Collaborators injected into the manifest approval route registration. */
export interface ManifestApprovalRouteDeps {
  service: ManifestApprovalService;
  /**
   * Resolves a manifest within the caller's organization. Without it every
   * request is answered 404, because ownership cannot be proven.
   */
  manifests?: ManifestOrgLookup;
}

function requireMember(request: FastifyRequest, reply: FastifyReply): OrgContext | null {
  const context = request.orgContext;
  if (!context) {
    void reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'an authenticated organization member is required' } });
    return null;
  }
  return context;
}

/**
 * Maker-checker approval workflow for Manifest DAGs.
 *
 * Approval rules:
 * - Creator cannot approve own manifest (enforced at activation time)
 * - 2+ distinct approvers required to activate
 * - Same user re-voting overwrites prior vote
 * - The voter is always the authenticated user, and only members of the
 *   organization that owns the manifest can vote on or read its approvals;
 *   another organization's manifest answers 404.
 *
 * The DB table manifest_approvals uses manifest_dag.id (not manifest.id)
 * as FK, so the hash → manifest_dag lookup is required first.
 */
export function registerManifestApprovalRoutes(app: FastifyInstance, deps: ManifestApprovalRouteDeps) {
  /** Returns the owned manifest's hash, or null after replying. */
  function ownedHash(request: FastifyRequest, reply: FastifyReply, context: OrgContext): string | null {
    const parsedParams = parseParams(reply, HashParamsSchema, request.params);
    if (!parsedParams.ok) return null;
    const { hash } = parsedParams.data;
    if (!deps.manifests?.findByHashInOrg(hash, context.orgId)) throw new NotFoundError('manifest', hash);
    return hash;
  }

  function vote(decision: 'approve' | 'reject') {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const context = requireMember(request, reply);
      if (!context) return;
      const hash = ownedHash(request, reply, context);
      if (!hash) return;
      const parsed = parseBody(reply, ManifestVoteSchema, request.body);
      if (!parsed.ok) return;

      const summary = deps.service.vote(hash, context.userId, decision, parsed.data.comment);
      if (!summary) throw new NotFoundError('manifest', hash);
      return reply.send(summary);
    };
  }

  app.post('/api/manifests/:hash/approve', vote('approve'));
  app.post('/api/manifests/:hash/reject', vote('reject'));

  app.get('/api/manifests/:hash/approvals', async (request, reply) => {
    const context = requireMember(request, reply);
    if (!context) return;
    const hash = ownedHash(request, reply, context);
    if (!hash) return;
    const summary = deps.service.get(hash);
    if (!summary) throw new NotFoundError('manifest', hash);
    return reply.send(summary);
  });
}
