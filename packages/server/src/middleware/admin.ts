import type { FastifyReply, FastifyRequest } from 'fastify';
import { OPERATOR_ONLY_ERROR_CODE } from '@promptsheon/shared';
import { getOrgContext } from './org-context.js';
import { effectiveOrgRole, type MemberRoleLookup } from './effective-role.js';

export { getOrgContext };

/**
 * Fastify decorator that asserts the request's orgContext.role is
 * 'admin'. Use after orgContextMiddleware has populated the context.
 *
 * Returns a 403 INSUFFICIENT_ROLE error if not, otherwise calls next().
 *
 * Usage:
 *
 *   app.get('/api/users', { preHandler: requireAdmin() }, handler);
 *
 * Or applied to an existing app at registration time (returning a
 * preHandler bound function).
 */
export function requireAdmin() {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    let ctx;
    try {
      ctx = getOrgContext(request);
    } catch {
      return reply
        .code(401)
        .send({ error: { code: 'NO_ORG_CONTEXT', message: 'admin route requires org context' } });
    }
    if (ctx.role !== 'admin') {
      return reply
        .code(403)
        .send({ error: { code: 'INSUFFICIENT_ROLE', message: 'Requires admin role' } });
    }
  };
}

/**
 * Whether the caller is an admin of the organization the request is
 * authenticated for. The check every admin-only route dependency uses.
 */
export function adminOnly(request: FastifyRequest): boolean {
  return request.orgContext?.role === 'admin';
}

/** The organization whose admins operate the platform, read on each check because it exists only once onboarding is done. */
export type OperatorOrganization = () => string | undefined;

/**
 * Builds the check for platform-operator routes: those whose effect spans
 * every organization, such as rotating the platform-wide vault key or
 * changing the install-wide model provider. An organization's admin is an
 * operator only when that organization is the one `operatorOrganization`
 * names; when it names none, no member is. Inside organization context the
 * resolved role decides. Routes outside it (onboarding) see only the
 * caller's key, so the check asks `memberRole` for the caller's current
 * membership in the operator organization and applies the same effective
 * role rule ({@link effectiveOrgRole}): a key that outlived its holder's
 * removal or demotion operates nothing. The development system principal,
 * which exists only while authentication is disabled, acts for the whole
 * platform and is always an operator.
 */
export function platformOperatorCheck(
  operatorOrganization: OperatorOrganization,
  memberRole: MemberRoleLookup,
): (request: FastifyRequest) => boolean {
  return (request) => {
    if (request.principal?.type === 'System') return true;
    const operatorOrgId = operatorOrganization();
    if (operatorOrgId === undefined) return false;
    const ctx = request.orgContext;
    if (ctx) return ctx.role === 'admin' && ctx.orgId === operatorOrgId;
    const principal = request.principal;
    if (principal?.type !== 'User' || principal.orgId !== operatorOrgId) return false;
    const currentRole = memberRole(operatorOrgId, principal.id);
    return currentRole !== null && effectiveOrgRole(principal.role, currentRole) === 'admin';
  };
}

/** The 403 body for a platform-operator route reached by anyone else. */
export function operatorOnlyError(what: string): { error: { code: string; message: string } } {
  return {
    error: {
      code: OPERATOR_ONLY_ERROR_CODE,
      message: `${what} applies to every organization; only a platform operator (an admin of PROMPTSHEON_OPERATOR_ORG_ID, or of the organization that onboarded the install when it is unset) may change it`,
    },
  };
}
