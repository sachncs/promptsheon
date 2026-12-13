import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Project } from '@promptsheon/shared';
import { buildRouteHarness, type CallerName, type RouteHarness } from './security/route-harness.js';
import type { SeededTenant } from './tenancy-fixtures.js';

/**
 * GET, PUT and DELETE /api/projects/:id through the production route
 * composition and access chain: API-key authentication, organization context,
 * the access matrix (readers read, contributors change) and the project
 * repository scoped to the caller's organization.
 */

let harness: RouteHarness;

beforeAll(async () => {
  harness = await buildRouteHarness();
}, 60_000);

afterAll(async () => {
  await harness.close();
});

const auth = (caller: CallerName, org: SeededTenant = harness.a) => ({ authorization: `Bearer ${harness.token(org, caller)}` });

/** Creates a project in `org`'s seeded workspace through the API, as its admin. */
async function createProject(org: SeededTenant, name: string, description: string): Promise<Project> {
  const response = await harness.app.inject({
    method: 'POST', url: '/api/projects', headers: auth('admin', org), payload: { workspaceId: org.workspaceId, name, description },
  });
  expect(response.statusCode).toBe(201);
  return response.json<Project>();
}

/** The project row as stored, or undefined once it is gone. */
function storedProject(id: string): { name: string; description: string } | undefined {
  return harness.db.prepare('SELECT name, description FROM projects WHERE id = ?').get(id) as { name: string; description: string } | undefined;
}

describe('GET /api/projects/:id', () => {
  it('returns the project to any member, a viewer included', async () => {
    const project = await createProject(harness.a, 'Read me', 'kept');
    const response = await harness.app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: auth('viewer') });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      id: project.id, workspaceId: harness.a.workspaceId, name: 'Read me', description: 'kept',
      createdAt: expect.any(String), updatedAt: expect.any(String),
    });
  });

  it('answers 404 NOT_FOUND for an id no project has', async () => {
    const response = await harness.app.inject({ method: 'GET', url: `/api/projects/${randomUUID()}`, headers: auth('viewer') });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND', message: expect.any(String) } });
  });

  it("hides another organization's project behind the same 404 as a missing one", async () => {
    const foreign = await createProject(harness.b, 'Theirs', 'secret plan');
    const response = await harness.app.inject({ method: 'GET', url: `/api/projects/${foreign.id}`, headers: auth('admin') });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(response.body).not.toContain('secret plan');
  });

  it('refuses an id that is not a UUID with 422 VALIDATION_ERROR', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/projects/not-a-uuid', headers: auth('viewer') });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
  });

  it('refuses a caller with no credential', async () => {
    const project = await createProject(harness.a, 'Anonymous', '');
    expect((await harness.app.inject({ method: 'GET', url: `/api/projects/${project.id}` })).statusCode).toBe(401);
  });
});

describe('PUT /api/projects/:id', () => {
  it('renames the project for an editor, persists it and returns the updated project', async () => {
    const project = await createProject(harness.a, 'Before', 'kept');
    const response = await harness.app.inject({
      method: 'PUT', url: `/api/projects/${project.id}`, headers: auth('editor'), payload: { name: 'After', description: 'changed' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: project.id, workspaceId: harness.a.workspaceId, name: 'After', description: 'changed' });
    expect(storedProject(project.id)).toEqual({ name: 'After', description: 'changed' });
  });

  it('changes only the fields the body names, so a rename keeps the description', async () => {
    const project = await createProject(harness.a, 'Named', 'a description worth keeping');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/projects/${project.id}`, headers: auth('editor'), payload: { name: 'Renamed' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ name: 'Renamed', description: 'a description worth keeping' });
    expect(storedProject(project.id)).toEqual({ name: 'Renamed', description: 'a description worth keeping' });
  });

  it('refuses a viewer with 403 INSUFFICIENT_ROLE and changes nothing', async () => {
    const project = await createProject(harness.a, 'Guarded', 'g');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/projects/${project.id}`, headers: auth('viewer'), payload: { name: 'Hijacked' } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE', message: expect.any(String) } });
    expect(storedProject(project.id)).toEqual({ name: 'Guarded', description: 'g' });
  });

  it('refuses an invalid body with 422 VALIDATION_ERROR and changes nothing', async () => {
    const project = await createProject(harness.a, 'Valid', 'v');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/projects/${project.id}`, headers: auth('editor'), payload: { name: '' } });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
    expect(storedProject(project.id)).toEqual({ name: 'Valid', description: 'v' });
  });

  it('answers 404 for a missing project', async () => {
    const response = await harness.app.inject({ method: 'PUT', url: `/api/projects/${randomUUID()}`, headers: auth('editor'), payload: { name: 'Ghost' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it("answers 404 for another organization's project and leaves it unchanged", async () => {
    const foreign = await createProject(harness.b, 'Theirs', 'untouched');
    const response = await harness.app.inject({ method: 'PUT', url: `/api/projects/${foreign.id}`, headers: auth('admin'), payload: { name: 'Taken' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(storedProject(foreign.id)).toEqual({ name: 'Theirs', description: 'untouched' });
  });
});

describe('DELETE /api/projects/:id', () => {
  it('deletes the project for an editor with 204, after which it reads as 404', async () => {
    const project = await createProject(harness.a, 'Doomed', '');
    const response = await harness.app.inject({ method: 'DELETE', url: `/api/projects/${project.id}`, headers: auth('editor') });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(storedProject(project.id)).toBeUndefined();
    expect((await harness.app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: auth('editor') })).statusCode).toBe(404);
    // A second delete finds nothing to remove.
    expect((await harness.app.inject({ method: 'DELETE', url: `/api/projects/${project.id}`, headers: auth('editor') })).statusCode).toBe(404);
  });

  it('refuses a viewer with 403 INSUFFICIENT_ROLE and keeps the project', async () => {
    const project = await createProject(harness.a, 'Kept', '');
    const response = await harness.app.inject({ method: 'DELETE', url: `/api/projects/${project.id}`, headers: auth('viewer') });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE' } });
    expect(storedProject(project.id)).toEqual({ name: 'Kept', description: '' });
  });

  it("answers 404 for another organization's project and keeps it", async () => {
    const foreign = await createProject(harness.b, 'Survivor', '');
    const response = await harness.app.inject({ method: 'DELETE', url: `/api/projects/${foreign.id}`, headers: auth('admin') });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(storedProject(foreign.id)).toEqual({ name: 'Survivor', description: '' });
  });

  it('refuses an id that is not a UUID with 422 VALIDATION_ERROR', async () => {
    const response = await harness.app.inject({ method: 'DELETE', url: '/api/projects/not-a-uuid', headers: auth('editor') });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });
});
