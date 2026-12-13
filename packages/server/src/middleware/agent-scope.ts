/** One kind of request an agent credential scope admits. */
interface AgentRouteGrant {
  /** HTTP method, upper case. */
  method: string;
  /**
   * Registered route pattern (as Fastify reports it in `routeOptions.url`)
   * the grant covers: the pattern itself and every pattern below it.
   */
  routePrefix: string;
}

/**
 * The single table of what an agent credential (SVID) may call over HTTP,
 * by the scopes it was minted with. Anything not listed here is refused, so a
 * new route never becomes reachable by an agent by accident.
 *
 * - `gateway`: the OpenAI-compatible model gateway, the HTTP surface built
 *   for workloads (list models, create a chat completion).
 * - `memory` and `tool`: minted by default alongside `gateway`, but an agent's
 *   memory and tool calls are made inside the run and authorized there by the
 *   Cedar tool policy; no HTTP route serves them to an agent, so these scopes
 *   grant none.
 */
export const AGENT_SCOPE_ROUTES: Readonly<Record<string, readonly AgentRouteGrant[]>> = {
  gateway: [
    { method: 'GET', routePrefix: '/v1/models' },
    { method: 'POST', routePrefix: '/v1/chat/completions' },
  ],
  memory: [],
  tool: [],
};

/** Whether `routePattern` is `prefix` itself or a pattern below it. */
function underPrefix(routePattern: string, prefix: string): boolean {
  return routePattern === prefix || routePattern.startsWith(`${prefix}/`);
}

/**
 * Whether an agent credential holding `scopes` may make a `method` request to
 * the route registered as `routePattern`. Unknown scopes grant nothing, and a
 * request that matched no route (`routePattern` undefined) is never admitted.
 */
export function agentScopeAllows(scopes: readonly string[], method: string, routePattern: string | undefined): boolean {
  if (routePattern === undefined) return false;
  return scopes.some((scope) =>
    Object.hasOwn(AGENT_SCOPE_ROUTES, scope)
    && (AGENT_SCOPE_ROUTES[scope] ?? []).some((grant) => grant.method === method && underPrefix(routePattern, grant.routePrefix)));
}
