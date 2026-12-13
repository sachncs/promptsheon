import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRouteHarness, type CallerName, type RouteHarness } from './security/route-harness.js';
import type { SeededTenant } from './tenancy-fixtures.js';
import { gatedRouteApp } from './helpers/gated-route-app.js';
import { registerUserRoutes } from '../src/routes/users.js';
import { UserRepo } from '../src/repos/user.js';
import { AuditChain } from '../src/audit/chain.js';

/**
 * GET /api/users/me and GET /api/users/:id through the production route
 * composition and access chain. Any member reads their own record; only an
 * admin looks up another member, and never one outside the organization.
 */

let harness: RouteHarness;

beforeAll(async () => {
  harness = await buildRouteHarness();
}, 60_000);

afterAll(async () => {
  await harness.close();
});

const auth = (caller: CallerName, org: SeededTenant = harness.a) => ({ authorization: `Bearer ${harness.token(org, caller)}` });

/** The public shape of a seeded caller's user record. */
function seededUser(org: SeededTenant, caller: CallerName): Record<string, unknown> {
  const id = harness.userId(org, caller);
  return { id, email: `${id}@example.test`, name: id, role: expect.any(String), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
}

describe('GET /api/users/me', () => {
  it('returns the calling member, whatever their role', async () => {
    for (const caller of ['viewer', 'editor', 'approver', 'admin'] as const) {
      const response = await harness.app.inject({ method: 'GET', url: '/api/users/me', headers: auth(caller) });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject(seededUser(harness.a, caller));
    }
  });

  it('answers each organization with its own member', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/users/me', headers: auth('viewer', harness.b) });
    expect(response.json()).toMatchObject({ id: harness.userId(harness.b, 'viewer') });
  });

  it('never returns a credential or key hash with the record', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/users/me', headers: auth('admin') });
    expect(response.body).not.toMatch(/key_hash|keyHash|psk_/);
  });

  it('refuses a caller who has left the organization with 403 NOT_ORG_MEMBER, before any lookup', async () => {
    const userId = harness.userId(harness.a, 'editor');
    const membership = harness.db.prepare('SELECT role, joined_at AS joinedAt FROM org_members WHERE org_id = ? AND user_id = ?')
      .get(harness.a.orgId, userId) as { role: string; joinedAt: string };
    harness.db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?').run(harness.a.orgId, userId);
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/users/me', headers: auth('editor') });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: { code: 'NOT_ORG_MEMBER', message: 'User is not a member of the org' } });
    } finally {
      harness.db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(harness.a.orgId, userId, membership.role, membership.joinedAt);
    }
  });

  it('answers 404 NOT_FOUND when the organization context names a user with no record', async () => {
    const app = await gatedRouteApp(
      () => ({ orgId: harness.a.orgId, role: 'viewer', userId: 'user-without-record' }),
      (instance) => registerUserRoutes(instance, { userRepo: new UserRepo(harness.db), auditChain: new AuditChain(harness.db, false) }),
    );
    try {
      const response = await app.inject({ method: 'GET', url: '/api/users/me' });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Current user not found' } });
    } finally {
      await app.close();
    }
  });

  it('refuses a caller with no credential with 401', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/users/me' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: expect.any(String) } });
  });
});

describe('GET /api/users/:id', () => {
  it('returns a member of the organization to an admin', async () => {
    const target = harness.userId(harness.a, 'viewer');
    const response = await harness.app.inject({ method: 'GET', url: `/api/users/${target}`, headers: auth('admin') });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(seededUser(harness.a, 'viewer'));
  });

  it('refuses every role below admin with 403 INSUFFICIENT_ROLE, even for their own id', async () => {
    for (const caller of ['viewer', 'editor', 'approver', 'demotedAdmin'] as const) {
      const response = await harness.app.inject({ method: 'GET', url: `/api/users/${harness.userId(harness.a, caller)}`, headers: auth(caller) });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE', message: expect.any(String) } });
    }
  });

  it('answers 404 NOT_FOUND for an id no user has', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/users/user-nobody', headers: auth('admin') });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'User not found' } });
  });

  it("hides another organization's member behind the same 404 as a missing user", async () => {
    const foreign = harness.userId(harness.b, 'viewer');
    const response = await harness.app.inject({ method: 'GET', url: `/api/users/${foreign}`, headers: auth('admin') });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    expect(response.body).not.toContain('@example.test');
  });

  it('refuses an id that is only whitespace with 422 VALIDATION_ERROR', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/users/%20%20', headers: auth('admin') });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
  });
});
