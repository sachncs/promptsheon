import type { FastifyRequest, FastifyReply } from 'fastify';
import { CedarAuthorizer } from './authorizer.js';
import { principalEntities, principalToUid, type Principal } from './principal.js';

export { CedarAuthorizer } from './authorizer.js';

/** Action, resource and authorizer a Cedar route gate evaluates. */
export interface CedarGateOptions {
  /**
   * The Cedar action the route is performing. Each route passes
   * a specific value, e.g. `Action::"Agent::Publish"`.
   */
  action: string;
  /**
   * The Cedar resource. For org-scoped routes, this is typically
   * `Resource::"default"` because the policy file already
   * applies the role check (Role::"admin" etc.); the per-resource
   * authz lives in higher-level policies.
   */
  resource?: string;
  /**
   * Optional pre-loaded authorizer. If omitted, the helper
   * constructs one fresh on every call. Tests pass a fixture;
   * production wires the boot-loaded instance via setup.
   */
  authorizer?: CedarAuthorizer;
}

/**
 * Build a Fastify preHandler that gates the request on a Cedar
 * decision. The principal must already be established by the
 * authentication middleware; raw headers are never interpreted by
 * the policy layer. A user is evaluated as a User entity whose
 * parent is their role in the request's organization. A request
 * without a principal is refused (401), and so is every request
 * while no policy is loaded (503): the gate never falls open.
 */
export function cedarGate(opts: CedarGateOptions) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const principal = extractPrincipal(request);
    if (principal === null) {
      // A gated route never runs for an unverified caller, even if an earlier hook let it through.
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'authentication required' } });
    }
    const authorizer = opts.authorizer ?? loadDefaultAuthorizer();
    if (authorizer === null) {
      // Without a loaded policy there is no decision to trust: deny rather than fall open.
      return reply.code(503).send({ error: { code: 'POLICY_UNAVAILABLE', message: 'authorization policy is not loaded' } });
    }
    const decision = authorizer.authorize({
      principal: principalToUid(principal),
      action: { __entity: { type: 'promptsheon::Action', id: opts.action } },
      resource: { __entity: { type: 'promptsheon::Resource', id: opts.resource ?? 'default' } },
      entities: principalEntities(principal),
    });
    if (!decision.allow) {
      return reply.code(403).send({
        error: {
          code: 'FORBIDDEN',
          message: `Cedar policy denied: ${opts.action}`,
          reasons: decision.reasons,
        },
      });
    }
  };
}

/**
 * The verified caller. A user is evaluated with the role the org context
 * resolved for them (the lesser of their credential's role and their current
 * membership, see `effectiveOrgRole`), never with the role their credential
 * was minted with; a user principal with no resolved membership has no role
 * to authorize and is refused. Agent and System principals are taken as
 * established. Without a principal, the member the org context resolved,
 * else an authenticated user with their account role.
 */
function extractPrincipal(request: FastifyRequest): Principal | null {
  const context = request.orgContext;
  const principal = request.principal;
  if (principal?.type === 'User') {
    if (context?.userId !== principal.id) return null;
    return { type: 'User', id: context.userId, orgId: context.orgId, role: context.role };
  }
  if (principal) return principal;
  if (context) return { type: 'User', id: context.userId, orgId: context.orgId, role: context.role };
  if (request.userId) {
    const orgId = request.agentOrgId ?? request.orgContext?.orgId ?? 'unscoped';
    return {
      type: 'User',
      id: request.userId,
      orgId,
      role: request.orgContext?.role ?? request.userRole ?? 'viewer',
    };
  }
  return null;
}

let defaultAuthorizer: CedarAuthorizer | null = null;

function loadDefaultAuthorizer(): CedarAuthorizer | null {
  if (defaultAuthorizer !== null) return defaultAuthorizer;
  const policyPath = process.env['PROMPTSHEON_POLICY_FILE'];
  if (!policyPath) return null;
  defaultAuthorizer = new CedarAuthorizer({ policyPath });
  try {
    defaultAuthorizer.load();
  } catch {
    defaultAuthorizer = null;
  }
  return defaultAuthorizer;
}

/**
 * Used by the boot sequence (IN-0.8) to install the singleton
 * authorizer so the per-request load isn't paying the parse cost
 * on every call. Optional in tests; required in production.
 */
export function installDefaultAuthorizer(authorizer: CedarAuthorizer): void {
  defaultAuthorizer = authorizer;
}
