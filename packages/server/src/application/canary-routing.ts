import { CANARY_SEGMENT_HEADER_PREFIX, matchesCanarySegment, parseCanarySegment, type CanaryRequestContext } from '@promptsheon/shared';

/** The share, in percent, that stands for all of a stable release's traffic. */
const FULL_TRAFFIC_PERCENT = 100;

/**
 * A release a request may be routed to. A stable (active) release carries no
 * `canaryOf`; a canary names the stable release whose traffic it may take,
 * and may carry the source of its rule's segment expression.
 */
export interface CanaryRelease {
  id: string;
  canaryPercent: number;
  /** For a canary, the id of the stable release in the pool it diverts traffic from. */
  canaryOf?: string | undefined;
  /** For a canary, its rule's segment expression; null or absent targets every request. */
  segmentExpr?: string | null | undefined;
}

/**
 * Picks the release that serves one request.
 *
 * First a stable release is picked: a single one always wins, including at
 * zero weight; several are weighted by their `canaryPercent`, as before
 * canaries could be routed to. Then each canary of that stable release whose
 * segment matches the request is eligible, and one draw over 0-100 diverts
 * the request to a canary with probability equal to its `canaryPercent`
 * (eligible canaries share the 100 points in pool order). A request outside
 * every canary's segment always gets the stable release. A stored segment
 * that no longer parses matches nothing, so its canary serves no one.
 *
 * Deterministic for a given `rng`: it is called once to pick among several
 * stable releases, then once more when a canary is eligible.
 */
export function selectByCanary(
  pool: readonly CanaryRelease[],
  request: CanaryRequestContext = {},
  rng: () => number = Math.random,
): string | null {
  const stable = pool.filter((release) => release.canaryOf === undefined);
  const stableId = selectStable(stable, rng);
  if (stableId === null) return null;
  const eligible = pool.filter((release) => release.canaryOf === stableId && release.canaryPercent > 0 && inSegment(release, request));
  if (eligible.length === 0) return stableId;
  const target = rng() * FULL_TRAFFIC_PERCENT;
  let accumulated = 0;
  for (const canary of eligible) {
    accumulated += canary.canaryPercent;
    if (target < accumulated) return canary.id;
  }
  return stableId;
}

function selectStable(pool: readonly CanaryRelease[], rng: () => number): string | null {
  const [first] = pool;
  if (!first) return null;
  if (pool.length === 1) return first.id;
  const total = pool.reduce((sum, release) => sum + release.canaryPercent, 0);
  if (total <= 0) return first.id;
  const target = rng() * total;
  let accumulated = 0;
  for (const release of pool) {
    accumulated += release.canaryPercent;
    if (target < accumulated) return release.id;
  }
  return pool[pool.length - 1]!.id;
}

/**
 * Whether `request` is in the canary's segment: every request when it has
 * none, none when its stored expression no longer parses.
 */
export function inSegment(canary: Pick<CanaryRelease, 'segmentExpr'>, request: CanaryRequestContext): boolean {
  if (canary.segmentExpr === null || canary.segmentExpr === undefined) return true;
  const parsed = parseCanarySegment(canary.segmentExpr);
  return parsed.ok && matchesCanarySegment(parsed.segment, request);
}

/**
 * What canary segments may see of an HTTP request: who sent it, for which
 * organization and environment, and its `x-segment-*` headers. No other
 * header is kept, so credentials never reach a segment. A header sent more
 * than once is left out, since it has no single value to compare.
 */
export function canaryRequestContextOf(request: {
  organizationId: string;
  userId: string | null | undefined;
  environment: string;
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}): CanaryRequestContext {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (lower.startsWith(CANARY_SEGMENT_HEADER_PREFIX) && typeof value === 'string') headers[lower] = value;
  }
  return {
    organizationId: request.organizationId,
    userId: request.userId ?? undefined,
    environment: request.environment,
    headers,
  };
}
