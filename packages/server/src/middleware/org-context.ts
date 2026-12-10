import type { FastifyRequest, FastifyReply } from 'fastify';
import { MembershipRepo } from '../repos/org.js';
import type { OrgRole } from '@promptsheon/shared';

declare module 'fastify' {
  interface FastifyRequest {
    orgContextBypass?: boolean;
    orgContext?: OrgContext;
  }
}

/** Authenticated user, organization and role attached to a request. */
export interface OrgContext {
  userId: string;
  orgId: string;
  role: OrgRole;
}

/**
 * Extract organization context from the authenticated principal.
 *
 * Verifies the principal's organization membership and attaches the
 * role to request.orgContext. Tenant headers are deliberately ignored;
 * organization scope is established only by authentication.
 *
 * Bypassed if request.orgContextBypass is set (for system routes).
 *
 */
export function orgContextMiddleware(
  deps: {
    membershipRepo: MembershipRepo;
    systemOrganizationId?: () => string | undefined;
  },
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = request.principal;
    if (principal?.type === 'System' && deps.systemOrganizationId) {
      const orgId = deps.systemOrganizationId();
      if (!orgId) {
        return reply.code(503).send({
          error: { code: 'SYSTEM_ORG_UNAVAILABLE', message: 'No local organization is available for the development principal' },
        });
      }
      request.orgContext = { userId: principal.id, orgId, role: 'admin' };
      return;
    }
    if (request.orgContextBypass) return;

    if (!principal || principal.type === 'Agent' || principal.type === 'System') {
      return reply.code(401).send({ error: { code: 'MISSING_ORG_CONTEXT', message: 'authenticated organization context required' } });
    }
    const { id: userId, orgId } = principal;

    const members = deps.membershipRepo.findOrgMembers(orgId);
    const member = members.find((m) => m.userId === userId);
    if (!member) {
      return reply.code(403).send({ error: { code: 'NOT_ORG_MEMBER', message: 'User is not a member of the org' } });
    }

    request.orgContext = {
      userId,
      orgId,
      role: member.role,
    };
  };
}

/**
 * Role-check middleware. Use after orgContextMiddleware. Returns 403
 * if the user's org role is not in the allowed list.
 */
export function requireRole(allowedRoles: OrgRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const ctx = request.orgContext;
    if (!ctx) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'orgContextMiddleware must run first' } });
    }
    if (!allowedRoles.includes(ctx.role)) {
      return reply.code(403).send({ error: { code: 'INSUFFICIENT_ROLE', message: `Requires one of: ${allowedRoles.join(', ')}` } });
    }
  };
}

/**
 * Returns the request's organization context. Throws when authentication did not establish one, so
 * a handler can never run unscoped.
 */
export function getOrgContext(request: FastifyRequest): OrgContext {
  const ctx = request.orgContext;
  if (!ctx) throw new Error('orgContext not set on request');
  return ctx;
}

/**
 * Bind a route's organization identifier to the authenticated context.
 *
 * Fails closed: a request without an authenticated organization, or one
 * naming a different organization, receives 404 (indistinguishable from a
 * missing organization) and the function returns `false`.
 */
export function assertOrgScope(
  request: FastifyRequest,
  requestedOrgId: string,
  reply: FastifyReply,
): boolean {
  const activeOrgId = organizationIdOf(request);
  if (!activeOrgId || activeOrgId !== requestedOrgId) {
    void reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
    return false;
  }
  return true;
}

/**
 * The organization the request is authenticated for — a member's
 * organization or an agent credential's — or null when there is none. Use
 * {@link requireOrganizationId} to also answer 401 in that case.
 */
export function organizationIdOf(request: FastifyRequest): string | null {
  return request.orgContext?.orgId ?? request.agentOrgId ?? null;
}

/**
 * Returns the organization the request is authenticated for — a member's
 * organization or an agent credential's — or replies 401 `NO_ORG_CONTEXT`
 * and returns null when there is none.
 */
export function requireOrganizationId(request: FastifyRequest, reply: FastifyReply): string | null {
  const organizationId = organizationIdOf(request);
  if (organizationId) return organizationId;
  void reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
  return null;
}

/**
 * Returns the authenticated organization member, or replies 401
 * `NO_ORG_CONTEXT` and returns null. Use it where the actor must be a person
 * (votes, reviews, acknowledgements) rather than an agent credential.
 */
export function requireOrgMember(request: FastifyRequest, reply: FastifyReply): OrgContext | null {
  const context = request.orgContext;
  if (context) return context;
  void reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'an authenticated organization member is required' } });
  return null;
}
