import type { FastifyRequest, FastifyReply } from 'fastify';
import { MembershipRepo } from '../repos/org.js';
import type { OrgRole } from '@promptsheon/shared';
import { effectiveOrgRole } from './effective-role.js';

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
 * effective role (the lesser of the credential's role and the current
 * membership role, see {@link effectiveOrgRole}) to request.orgContext and
 * to request.principal, so every authorization check sees the same role.
 * Tenant headers are deliberately ignored; organization scope is
 * established only by authentication.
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

    const memberRole = deps.membershipRepo.findOrgRole(orgId, userId);
    if (memberRole === null) {
      return reply.code(403).send({ error: { code: 'NOT_ORG_MEMBER', message: 'User is not a member of the org' } });
    }

    // The credential's role is a ceiling, the membership the current grant:
    // every check downstream (Cedar, requireAdmin, requireRole, viewers) sees
    // the lesser, so a key outliving a demotion keeps none of its old reach.
    const role = effectiveOrgRole(principal.role, memberRole);
    request.orgContext = { userId, orgId, role };
    request.principal = { ...principal, role };
    request.userRole = role;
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

/** Methods that only read. */
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Routes a viewer may call with a writing method: signing in and out, and
 * calls that only compute an answer from their input without changing state
 * or spending on a model.
 */
export const VIEWER_WRITE_ROUTES: ReadonlySet<string> = new Set([
  '/api/auth/session',
  '/api/auth/logout',
  '/api/eval/calibrate',
  '/api/manifests/validate',
  '/api/permissions/simulate',
  '/api/workspaces/:workspaceId/agent-specifications/diff',
  '/api/workspaces/:workspaceId/agent-specifications/validate',
]);

/**
 * Keeps viewers read-only across every route. A member whose role in the
 * organization is `viewer` may read, but any request that could change state
 * or spend is refused with 403 unless its route is in `allowed`. Requests
 * with no organization member (sign-in, signed webhooks) are left to their
 * own checks. Install after {@link orgContextMiddleware}.
 */
export function viewerReadOnly(allowed: ReadonlySet<string> = VIEWER_WRITE_ROUTES) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.orgContext?.role !== 'viewer' || READ_METHODS.has(request.method)) return;
    if (allowed.has(request.routeOptions.url ?? '')) return;
    return reply.code(403).send({ error: { code: 'INSUFFICIENT_ROLE', message: 'viewers have read-only access' } });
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
 * The member acting: the organization member the request resolved, else the
 * authenticated user, else `system`. Records who started a piece of work, so
 * the same member can be recognised when they come back to cancel it.
 */
export function actingMemberId(request: FastifyRequest): string {
  return request.orgContext?.userId ?? request.userId ?? 'system';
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
