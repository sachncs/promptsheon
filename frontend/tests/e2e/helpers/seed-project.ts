import { expect, request, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, type SessionInfo } from './seed-session';
import { connectReplayedClaude } from './claude';

/** An admin of a new organization connected to replayed Claude, with a workspace and a project. */
export interface SeededProject {
  admin: SessionInfo;
  /** An API client; the caller disposes it. */
  api: APIRequestContext;
  /** The admin's bearer header for `api`. */
  headers: Record<string, string>;
  workspaceId: string;
  projectId: string;
}

/**
 * Creates, through the API, an admin of a new organization named after
 * `name`, connects it to replayed Claude, and gives it a workspace and a
 * project, as onboarding and the workspace pages would.
 */
export async function seedProject(baseURL: string, name: string): Promise<SeededProject> {
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${Date.now()}`, adminEmail: `${name.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  const headers = { Authorization: `Bearer ${admin.apiKey}` };
  await connectReplayedClaude(api, baseURL, admin.apiKey);
  const workspace = await api.post('/api/workspaces', { headers, data: { name: `${name} workspace ${Date.now()}`, organization: admin.orgName } });
  expect(workspace.ok(), await workspace.text()).toBeTruthy();
  const workspaceId = ((await workspace.json()) as { id: string }).id;
  const project = await api.post('/api/projects', { headers, data: { workspaceId, name: 'Reviews', description: '' } });
  expect(project.ok(), await project.text()).toBeTruthy();
  return { admin, api, headers, workspaceId, projectId: ((await project.json()) as { id: string }).id };
}
