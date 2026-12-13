import { expect, request, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from '../../e2e/helpers/seed-session';
import { connectReplayedClaude } from '../../e2e/helpers/claude';
import { issueMemberApiKey } from '../../e2e/helpers/e2e-database';
import { seedCityCapability, type SeededCityCapability } from '../../e2e/helpers/city-agent';

/**
 * Preconditions a person would already have when a task starts: the one
 * organization the installation has (made by task 1 through onboarding, or
 * here through the bootstrap API when a walk runs on its own), its workspace
 * and project, and members to review a change. Only what a user would
 * already have is made here; the task itself is always walked in the browser.
 */

/** The organization a walk works in. */
export interface WalkOrg {
  admin: SessionInfo;
  api: APIRequestContext;
  headers: Record<string, string>;
  workspaceId: string;
  projectId: string;
}

async function json<T>(response: Awaited<ReturnType<APIRequestContext['get']>>, what: string): Promise<T> {
  expect(response.ok(), `${what}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/** The installation's admin, its first workspace and project, creating them only when missing. */
export async function walkOrg(baseURL: string): Promise<WalkOrg> {
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: 'Acme', adminName: 'Dana Admin', adminEmail: 'dana@acme.test' });
  const api = await request.newContext({ baseURL });
  const headers = { Authorization: `Bearer ${admin.apiKey}` };
  await connectReplayedClaude(api, baseURL, admin.apiKey);
  const workspaces = await json<{ items: Array<{ id: string }> }>(await api.get('/api/workspaces', { headers }), 'workspaces');
  const workspaceId = workspaces.items[0]?.id
    ?? (await json<{ id: string }>(await api.post('/api/workspaces', { headers, data: { name: 'Support', organization: admin.orgName } }), 'create workspace')).id;
  const projects = await json<Array<{ id: string }>>(await api.get('/api/projects', { headers, params: { workspaceId } }), 'projects');
  const projectId = projects[0]?.id
    ?? (await json<{ id: string }>(await api.post('/api/projects', { headers, data: { workspaceId, name: 'Reviews', description: '' } }), 'create project')).id;
  return { admin, api, headers, workspaceId, projectId };
}

/** Signs `session` in to the browser, as the console's own sign-in does. */
export async function signIn(page: Page, session: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, session);
}

/**
 * A member of the admin's organization with `role`, found by email or added,
 * and a key to sign them in with. Adding a member is the admin's work on the
 * users page; issuing their key stands in for their own sign-in.
 */
export async function member(org: WalkOrg, name: string, email: string, role: 'approver' | 'editor' | 'viewer'): Promise<SessionInfo> {
  const { users } = await json<{ users: Array<{ id: string; email: string; name: string }> }>(await org.api.get('/api/users', { headers: org.headers }), 'users');
  let user = users.find((candidate) => candidate.email === email);
  if (!user) {
    user = await json<{ id: string; email: string; name: string }>(await org.api.post('/api/users', { headers: org.headers, data: { email, name, role: role === 'viewer' ? 'reader' : 'editor' } }), 'create user');
    await json(await org.api.post(`/api/orgs/${org.admin.orgId}/members`, { headers: org.headers, data: { userId: user.id, role } }), 'add member');
  }
  return {
    userId: user.id,
    userName: name,
    userEmail: email,
    orgId: org.admin.orgId,
    orgName: org.admin.orgName,
    apiKey: issueMemberApiKey(user.id, org.admin.orgId, role === 'viewer' ? 'reader' : 'admin'),
    completedAt: new Date().toISOString(),
  };
}

/**
 * The capability whose single Claude exchange is recorded (it names the capital
 * of France), with one run. It is the only agent the replays can run, so the
 * tasks that need a working agent start from it.
 */
export async function cityCapability(org: WalkOrg, name: string): Promise<SeededCityCapability> {
  return seedCityCapability(org.api, org.headers, org.projectId, name);
}

/** The prompt file a team keeps in its repository, and the text main holds before the change. */
export const PROMPT_PATH = 'prompts/city-namer.md';
export const PROMPT_BEFORE = 'Answer with the single word that names the city. No punctuation.';
/** The prompt after the change task 5 makes and task 6 looks for on main. */
export const PROMPT_AFTER = 'Answer with the single word that names the capital city. No punctuation, no explanation.';

/**
 * The team's "agents" repository, whose protected main already holds the City
 * namer's prompt, found or created. Main takes the first commit while
 * unprotected (no approval required), then requires one approval, as a
 * repository looks once a team has adopted review.
 */
export async function agentsRepository(org: WalkOrg): Promise<{ id: string; name: string }> {
  const name = 'agents';
  const listed = await json<{ items?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>>(await org.api.get('/api/repos', { headers: org.headers, params: { workspaceId: org.workspaceId } }), 'repos');
  const existing = (Array.isArray(listed) ? listed : listed.items ?? []).find((repo) => repo.name === name);
  if (existing) return existing;
  const repo = await json<{ id: string; name: string }>(await org.api.post('/api/repos', { headers: org.headers, data: { workspaceId: org.workspaceId, name, minApprovers: 0 } }), 'create repo');
  await json(await org.api.put(`/api/repos/${repo.id}/contents/${PROMPT_PATH}`, { headers: org.headers, params: { ref: 'main' }, data: { path: PROMPT_PATH, content: PROMPT_BEFORE } }), 'stage prompt');
  await json(await org.api.post(`/api/repos/${repo.id}/commits`, { headers: org.headers, data: { ref: 'main', message: 'Add the City namer prompt' } }), 'commit prompt');
  await json(await org.api.patch(`/api/repos/${repo.id}`, { headers: org.headers, data: { minApprovers: 1 } }), 'protect main');
  return repo;
}
