import type { FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import { accessKey, routeAccess, type RouteAccess } from '../policy/access-matrix.js';
import { operatorOnlyError } from './admin.js';

/** Collaborators the access gate needs. */
export interface AccessGateDeps {
  /** Whether the caller is a platform operator; see `platformOperatorCheck`. */
  platformOperator: (request: FastifyRequest) => boolean;
}

/** Why `access` refuses the request, or undefined when it admits it. */
function refusal(access: RouteAccess, request: FastifyRequest, deps: AccessGateDeps): { status: number; code: string; message: string } | undefined {
  switch (access.kind) {
    case 'public':
    case 'credential':
    case 'onboarding':
      return undefined;
    case 'signedIn':
      return request.principal ? undefined : { status: 401, code: 'UNAUTHORIZED', message: 'Sign in to call this route' };
    case 'operator': {
      if (deps.platformOperator(request)) return undefined;
      const { error } = operatorOnlyError('This route');
      return { status: 403, ...error };
    }
    case 'members': {
      const context = request.orgContext;
      if (context) {
        return access.roles.includes(context.role)
          ? undefined
          : { status: 403, code: 'INSUFFICIENT_ROLE', message: `Requires one of: ${access.roles.join(', ')}` };
      }
      // An agent credential has no organization role; authentication already
      // limited it to the routes its scopes grant.
      if (request.principal?.type === 'Agent') return undefined;
      return { status: 401, code: 'MISSING_ORG_CONTEXT', message: 'authenticated organization context required' };
    }
  }
}

/**
 * Enforces {@link ACCESS_MATRIX} on every request that matched a route,
 * before the route's own checks run, so a handler that forgets its role check
 * still refuses everyone the matrix does. A matched route the matrix does not
 * list is refused: {@link requireClassifiedRoute} stops that at startup, and
 * this keeps it closed if a route is ever registered past that check.
 * Install after authentication and the organization context.
 */
export function accessMatrixGate(deps: AccessGateDeps) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const pattern = request.routeOptions.url;
    if (pattern === undefined) return;
    const access = routeAccess(request.method, pattern);
    const refused = access === undefined
      ? { status: 403, code: 'UNCLASSIFIED_ROUTE', message: 'This route has no access rule' }
      : refusal(access, request, deps);
    if (refused) return reply.code(refused.status).send({ error: { code: refused.code, message: refused.message } });
  };
}

/**
 * `onRoute` hook that fails registration of any route missing from
 * {@link ACCESS_MATRIX}, so an unclassified route stops the server at startup
 * instead of shipping with whatever checks its handler has.
 */
export function requireClassifiedRoute(route: RouteOptions): void {
  for (const method of [route.method].flat()) {
    if (routeAccess(method, route.url) === undefined) {
      throw new Error(`Route ${accessKey(method, route.url)} has no entry in ACCESS_MATRIX (src/policy/access-matrix.ts); add one before registering it`);
    }
  }
}
