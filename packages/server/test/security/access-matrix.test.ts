import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { OrgRole } from '@promptsheon/shared';
import { ACCESS_MATRIX, accessKey, type RouteAccess } from '../../src/policy/access-matrix.js';
import { buildRouteHarness, type CallerName, type RouteHarness } from './route-harness.js';
import type { SeededTenant } from '../tenancy-fixtures.js';

/** Routes a plugin registers outside the route composition the harness boots. */
const PLUGIN_ROUTES = new Set(['OPTIONS *']);

/** Callers by the organization role they act with; a demoted admin acts as an editor. */
const CALLER_ROLE: Record<CallerName, OrgRole> = {
  viewer: 'viewer',
  editor: 'editor',
  approver: 'approver',
  admin: 'admin',
  demotedAdmin: 'editor',
};

const REFUSED = new Set([401, 403]);

let harness: RouteHarness;

beforeAll(async () => {
  harness = await buildRouteHarness();
}, 60_000);

afterAll(async () => {
  await harness.close();
});

/**
 * The route's pattern with tenant `org`'s seeded ids in its path, the caller's
 * own id for a user parameter, and a placeholder for any other parameter.
 */
function concreteUrl(pattern: string, org: SeededTenant, userId: string): string {
  return pattern
    .replace(/:userId\b/g, userId)
    .replace(/:workspaceId\b/g, org.workspaceId)
    .replace(/:projectId\b/g, org.projectId)
    .replace(/:capabilityId\b/g, org.capabilityId)
    .replace(/:(orgId|organizationId)\b/g, org.orgId)
    .replace(/:[A-Za-z]+/g, 'unknown')
    .replace(/\*/g, 'unknown');
}

/** Calls a route of tenant A's as `caller` (a member of `org`, tenant A by default), or with no credential. */
async function call(method: string, pattern: string, caller: CallerName | undefined, org: SeededTenant = harness.a): Promise<{ status: number; code: string | undefined }> {
  const response = await harness.app.inject({
    method: method as 'GET',
    // A read names the caller themselves, so an own-record route admits them; a
    // write never does, so no call removes or demotes the caller for the next one.
    url: concreteUrl(pattern, harness.a, caller === undefined || method !== 'GET' ? 'unknown' : harness.userId(org, caller)),
    headers: caller === undefined ? {} : { authorization: `Bearer ${harness.token(org, caller)}` },
    ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
  });
  const body: unknown = response.body ? JSON.parse(response.body) : undefined;
  const code = typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'object' && body.error !== null && 'code' in body.error
    ? String(body.error.code)
    : undefined;
  return { status: response.statusCode, code };
}

const entries = Object.entries(ACCESS_MATRIX).filter(([key]) => !PLUGIN_ROUTES.has(key));
const byKind = (kind: RouteAccess['kind']) => entries.filter(([, access]) => access.kind === kind).map(([key]) => key);
const split = (key: string): [string, string] => {
  const space = key.indexOf(' ');
  return [key.slice(0, space), key.slice(space + 1)];
};

describe('the access matrix', () => {
  it('lists every registered route, and only registered routes', () => {
    const registered = new Set(harness.routes.map((route) => accessKey(route.method, route.url)));
    const listed = new Set(entries.map(([key]) => key));
    expect([...registered].filter((key) => !listed.has(key))).toEqual([]);
    expect([...listed].filter((key) => !registered.has(key))).toEqual([]);
  });

  it('names the same routes as the requirements ledger\'s route inventory, so the ledger counts every route', () => {
    const { routes } = z.object({ routes: z.array(z.object({ method: z.string(), path: z.string() })) })
      .parse(JSON.parse(readFileSync(new URL('../../../../docs/baseline/inventory.json', import.meta.url), 'utf8')));
    expect(routes.map((route) => accessKey(route.method, route.path)).sort()).toEqual(entries.map(([key]) => key).sort());
  });

  it.each(entries.filter(([, access]) => access.kind === 'members'))('%s refuses every role it does not list, before the route runs', async (key, access) => {
    if (access.kind !== 'members') return;
    const [method, pattern] = split(key);
    for (const caller of Object.keys(CALLER_ROLE) as CallerName[]) {
      if (access.roles.includes(CALLER_ROLE[caller])) continue;
      const result = await call(method, pattern, caller);
      expect({ caller, ...result }).toEqual({ caller, status: 403, code: 'INSUFFICIENT_ROLE' });
    }
  });

  it.each(entries.filter(([, access]) => access.kind === 'members'))('%s admits every role it lists', async (key, access) => {
    if (access.kind !== 'members') return;
    const [method, pattern] = split(key);
    for (const caller of Object.keys(CALLER_ROLE) as CallerName[]) {
      if (!access.roles.includes(CALLER_ROLE[caller])) continue;
      const result = await call(method, pattern, caller);
      expect({ caller, refused: REFUSED.has(result.status), ...result }).toMatchObject({ caller, refused: false });
    }
  });

  it('lets a viewer call the routes that only compute an answer from their input', async () => {
    const viewer = { authorization: `Bearer ${harness.token(harness.a, 'viewer')}` };
    const calibrate = await harness.app.inject({ method: 'POST', url: '/api/eval/calibrate', headers: viewer, payload: {} });
    const diff = await harness.app.inject({ method: 'POST', url: `/api/workspaces/${harness.a.workspaceId}/agent-specifications/diff`, headers: viewer, payload: {} });
    expect([calibrate.statusCode, diff.statusCode].filter((status) => REFUSED.has(status))).toEqual([]);
  });

  it.each(byKind('operator'))('%s refuses an ordinary organization\'s admin and admits a platform operator', async (key) => {
    const [method, pattern] = split(key);
    expect(await call(method, pattern, 'admin')).toEqual({ status: 403, code: 'OPERATOR_ONLY' });
    const operator = await call(method, pattern, 'admin', harness.operator);
    expect(REFUSED.has(operator.status), `${key} as operator: ${operator.status} ${operator.code ?? ''}`).toBe(false);
  });

  it.each(entries.filter(([, access]) => access.kind === 'members' || access.kind === 'operator' || access.kind === 'signedIn').map(([key]) => key))(
    '%s refuses a caller with no credential',
    async (key) => {
      const [method, pattern] = split(key);
      expect((await call(method, pattern, undefined)).status).toBe(401);
    },
  );

  it.each(byKind('public'))('%s answers a caller with no credential', async (key) => {
    const [method, pattern] = split(key);
    expect(REFUSED.has((await call(method, pattern, undefined)).status)).toBe(false);
  });

  it.each(byKind('credential'))('%s refuses an API key in place of its own credential', async (key) => {
    const [method, pattern] = split(key);
    const result = await call(method, pattern, 'admin');
    expect(REFUSED.has(result.status) || result.status === 404, `${key}: ${result.status}`).toBe(true);
  });
});
