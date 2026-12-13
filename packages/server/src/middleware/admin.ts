import type { FastifyReply, FastifyRequest } from 'fastify';
import { getOrgContext } from './org-context.js';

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

/**
 * Builds the check for platform-operator routes: those whose effect spans
 * every organization, such as rotating the platform-wide vault key. An
 * organization's admin is an operator only when that organization is the one
 * named by `operatorOrganizationId` (`PROMPTSHEON_OPERATOR_ORG_ID`); with it
 * unset no member is. The development system principal, which exists only
 * while authentication is disabled, acts for the whole platform and is
 * always an operator.
 */
export function platformOperatorCheck(operatorOrganizationId: string | undefined): (request: FastifyRequest) => boolean {
  return (request) => {
    if (request.principal?.type === 'System') return true;
    const ctx = request.orgContext;
    // An organization id is never undefined, so with no operator organization configured no admin matches.
    return ctx?.role === 'admin' && ctx.orgId === operatorOrganizationId;
  };
}
