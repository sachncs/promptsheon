import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UpdateCapabilitySchema, UpdateProjectSchema, UpdateWorkspaceSchema, type Workspace } from '@promptsheon/shared';
import { buildRouteHarness, type CallerName, type RouteHarness } from './security/route-harness.js';
import type { SeededTenant } from './tenancy-fixtures.js';

/**
 * PUT /api/workspaces/:id through the production route composition and access
 * chain: contributors change a workspace of their own organization, and no
 * one changes another organization's.
 */

let harness: RouteHarness;

beforeAll(async () => {
  harness = await buildRouteHarness();
}, 60_000);

afterAll(async () => {
  await harness.close();
});

const auth = (caller: CallerName, org: SeededTenant = harness.a) => ({ authorization: `Bearer ${harness.token(org, caller)}` });

/** Creates a workspace in `org` through the API, as its admin. */
async function createWorkspace(org: SeededTenant, name: string, organization: string): Promise<Workspace> {
  const response = await harness.app.inject({ method: 'POST', url: '/api/workspaces', headers: auth('admin', org), payload: { name, organization } });
  expect(response.statusCode).toBe(201);
  return response.json<Workspace>();
}

function storedWorkspace(id: string): { name: string; organization: string; orgId: string } | undefined {
  return harness.db.prepare('SELECT name, organization, org_id AS orgId FROM workspaces WHERE id = ?').get(id) as
    { name: string; organization: string; orgId: string } | undefined;
}

describe('PUT /api/workspaces/:id', () => {
  it('updates the workspace for an editor, persists it and returns it', async () => {
    const workspace = await createWorkspace(harness.a, 'Before', 'Team A');
    const response = await harness.app.inject({
      method: 'PUT', url: `/api/workspaces/${workspace.id}`, headers: auth('editor'), payload: { name: 'After', organization: 'Team B' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      id: workspace.id, name: 'After', organization: 'Team B', createdAt: workspace.createdAt, updatedAt: expect.any(String),
    });
    expect(storedWorkspace(workspace.id)).toEqual({ name: 'After', organization: 'Team B', orgId: harness.a.orgId });
  });

  it('changes only the fields the body names, so a rename keeps the organization label', async () => {
    const workspace = await createWorkspace(harness.a, 'Named', 'Platform team');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/workspaces/${workspace.id}`, headers: auth('editor'), payload: { name: 'Renamed' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ name: 'Renamed', organization: 'Platform team' });
    expect(storedWorkspace(workspace.id)).toMatchObject({ name: 'Renamed', organization: 'Platform team' });
  });

  it('lets an approver and an admin change it too, as contributors', async () => {
    const workspace = await createWorkspace(harness.a, 'Shared', '');
    for (const caller of ['approver', 'admin'] as const) {
      const response = await harness.app.inject({ method: 'PUT', url: `/api/workspaces/${workspace.id}`, headers: auth(caller), payload: { name: `by ${caller}` } });
      expect(response.statusCode).toBe(200);
      expect(storedWorkspace(workspace.id)?.name).toBe(`by ${caller}`);
    }
  });

  it('refuses a viewer with 403 INSUFFICIENT_ROLE and changes nothing', async () => {
    const workspace = await createWorkspace(harness.a, 'Guarded', 'G');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/workspaces/${workspace.id}`, headers: auth('viewer'), payload: { name: 'Hijacked' } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE', message: expect.any(String) } });
    expect(storedWorkspace(workspace.id)).toMatchObject({ name: 'Guarded', organization: 'G' });
  });

  it('refuses an invalid body with 422 VALIDATION_ERROR and changes nothing', async () => {
    const workspace = await createWorkspace(harness.a, 'Valid', '');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/workspaces/${workspace.id}`, headers: auth('editor'), payload: { name: 'x'.repeat(256) } });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
    expect(storedWorkspace(workspace.id)?.name).toBe('Valid');
  });

  it('refuses an id that is not a UUID with 422 VALIDATION_ERROR', async () => {
    const response = await harness.app.inject({ method: 'PUT', url: '/api/workspaces/not-a-uuid', headers: auth('editor'), payload: { name: 'n' } });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('answers 404 NOT_FOUND for a missing workspace', async () => {
    const response = await harness.app.inject({ method: 'PUT', url: `/api/workspaces/${randomUUID()}`, headers: auth('editor'), payload: { name: 'Ghost' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND', message: expect.any(String) } });
  });

  it("answers 404 for another organization's workspace and leaves it unchanged", async () => {
    const response = await harness.app.inject({ method: 'PUT', url: `/api/workspaces/${harness.b.workspaceId}`, headers: auth('admin'), payload: { name: 'Taken' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(storedWorkspace(harness.b.workspaceId)).toEqual({ name: 'b', organization: '', orgId: harness.b.orgId });
  });
});

describe('partial update schemas', () => {
  // A field the body leaves out must stay out of the parsed update, or the
  // repository would overwrite the stored value with the create-time default.
  it('leave out every field the body does not name', () => {
    expect(UpdateWorkspaceSchema.parse({ name: 'n' })).toEqual({ name: 'n' });
    expect(UpdateProjectSchema.parse({ name: 'n' })).toEqual({ name: 'n' });
    expect(UpdateCapabilitySchema.parse({ selfEvolveEnabled: true })).toEqual({ selfEvolveEnabled: true });
  });
});
