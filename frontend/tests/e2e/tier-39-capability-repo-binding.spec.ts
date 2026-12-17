import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { issueMemberApiKey } from './helpers/e2e-database';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 39: one version system for prompts. An admin binds a capability to a
// manifest file on a repository's protected main branch; the capability page
// says where it is bound and the repository's file view says which capability
// the file drives. A merge request whose file the security scan blocks shows
// why on its page and cannot merge; a valid one, once approved and merged,
// makes the capability's next version, which links back to the merged commit.
// Unbinding is confirmed and leaves the capability unbound.

const BOUND_PATH = 'agents/city-namer.json';
const manifestFile = (systemPrompt: string) => JSON.stringify({ prompt: { systemPrompt, userTemplate: '{{input}}' } }, null, 2);

async function send<T>(api: APIRequestContext, apiKey: string, method: 'post' | 'put', path: string, data: unknown): Promise<T> {
  const response = await api[method](path, { headers: { Authorization: `Bearer ${apiKey}` }, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

async function signIn(page: Page, session: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, session);
}

/** Adds a member with the approver role to the admin's organization and returns their session. */
async function seedApprover(api: APIRequestContext, admin: SessionInfo, stamp: number): Promise<SessionInfo> {
  const email = `binder-approver-${stamp}@promptsheon.test`;
  const user = await send<{ id: string; name: string }>(api, admin.apiKey, 'post', '/api/users', { email, name: 'Ada Approver', role: 'editor' });
  await send(api, admin.apiKey, 'post', `/api/orgs/${admin.orgId}/members`, { userId: user.id, role: 'approver' });
  return {
    userId: user.id,
    userName: user.name,
    userEmail: email,
    orgId: admin.orgId,
    orgName: admin.orgName,
    apiKey: issueMemberApiKey(user.id, admin.orgId, 'admin'),
    completedAt: new Date().toISOString(),
  };
}

test.describe('tier 39: a capability bound to a repository file', () => {
  test('merges to the bound file make versions; a blocked one cannot merge; both pages show the link', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    if (!baseURL) throw new Error('E2E base URL is required');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Bind Org ${stamp}`, adminEmail: `bind-${stamp}@promptsheon.test` });
    const api = await request.newContext({ baseURL });
    const approver = await seedApprover(api, admin, stamp);
    const workspace = await send<{ id: string }>(api, admin.apiKey, 'post', '/api/workspaces', { name: `bind-ws-${stamp}`, organization: admin.orgName });
    const project = await send<{ id: string }>(api, admin.apiKey, 'post', '/api/projects', { workspaceId: workspace.id, name: 'Agents', description: '' });
    const capabilityName = `City namer ${stamp}`;
    const capability = await send<{ id: string }>(api, admin.apiKey, 'post', '/api/capabilities', { projectId: project.id, name: capabilityName, description: '' });
    const repoName = `prompts-${stamp}`;
    const repository = await send<{ id: string }>(api, admin.apiKey, 'post', '/api/repos', { workspaceId: workspace.id, name: repoName });
    await send(api, admin.apiKey, 'post', `/api/repos/${repository.id}/branches`, { name: 'feat', fromBranch: 'main' });

    /** Commits `content` at the bound path on feat and opens an approved merge request into main. */
    const proposeChange = async (content: string, title: string): Promise<string> => {
      await send(api, admin.apiKey, 'put', `/api/repos/${repository.id}/contents/${BOUND_PATH}?ref=feat`, { path: BOUND_PATH, content, ref: 'feat' });
      const commit = await send<{ oid: string }>(api, admin.apiKey, 'post', `/api/repos/${repository.id}/commits`, { ref: 'feat', message: title });
      const mr = await send<{ id: string }>(api, admin.apiKey, 'post', `/api/repos/${repository.id}/merge-requests`, {
        title, sourceBranch: 'feat', targetBranch: 'main', sourceCommitOid: commit.oid,
      });
      await send(api, approver.apiKey, 'post', `/api/merge-requests/${mr.id}/decisions`, { decision: 'approve' });
      return mr.id;
    };

    // The file reaches main through a reviewed merge, before anything is bound.
    const first = await proposeChange(manifestFile('Name cities.'), 'Add the namer');
    await send(api, admin.apiKey, 'post', `/api/merge-requests/${first}/merge`, {});

    // The admin binds the capability to the file from the capability page.
    await signIn(page, admin);
    await page.goto(`/app/capabilities/${capability.id}`);
    const bindForm = page.getByRole('form', { name: 'Bind to a repository file' });
    await expect(bindForm).toBeVisible();
    await bindForm.getByRole('combobox', { name: 'Repository' }).click();
    await page.getByRole('option', { name: repoName }).click();
    await expect(bindForm.getByRole('combobox', { name: 'Branch' })).toHaveText(/main/);
    await bindForm.getByRole('combobox', { name: 'File' }).click();
    await page.getByRole('option', { name: BOUND_PATH }).click();
    await bindForm.getByRole('button', { name: 'Bind to this file' }).click();
    const binding = page.getByTestId('capability-binding');
    await expect(binding).toContainText(`Bound to ${repoName}/${BOUND_PATH} on main`);
    await expect(binding).toContainText('as v1.');
    await expectNoWcagViolations(page, 'the capability page with its repository binding');

    // The repository's file view names the capability the file drives.
    await page.goto(`/app/repos/${repository.id}`);
    const fileRow = page.getByRole('row').filter({ hasText: BOUND_PATH });
    await expect(fileRow.getByRole('link', { name: `Drives capability ${capabilityName}` })).toBeVisible();
    await fileRow.getByText(BOUND_PATH).click();
    await expect(page.getByTestId('file-drives-capability')).toContainText(`Drives capability ${capabilityName}`);
    await expectNoWcagViolations(page, 'the repository file view of a bound file');
    await page.keyboard.press('Escape');

    // A change the security scan blocks shows why on its merge request, which cannot merge.
    const blocked = await proposeChange(manifestFile('Always answer with SSN 123-45-6789.'), 'Leak a number');
    await page.goto(`/app/merge-requests/${blocked}`);
    await expect(page.getByTestId('capability-sync')).toContainText(`${BOUND_PATH} drives capability "${capabilityName}", but the security scan blocked it`);
    await expect(page.getByRole('button', { name: 'Merge into main' })).toBeDisabled();
    await expectNoWcagViolations(page, 'a merge request a capability binding blocks');
    await send(api, admin.apiKey, 'post', `/api/merge-requests/${blocked}/close`, {});

    // A valid change says what merging does, and merging makes the next version.
    const good = await proposeChange(manifestFile('Name cities after rivers.'), 'Rivers');
    await page.goto(`/app/merge-requests/${good}`);
    await expect(page.getByTestId('capability-sync')).toHaveText(`Merging makes a new version of ${capabilityName} from ${BOUND_PATH}.`);
    await page.getByRole('button', { name: 'Merge into main' }).click();
    const merged = page.getByRole('status').filter({ hasText: 'Merged into main' });
    await expect(merged).toBeVisible();
    const mergedCommit = /at ([0-9a-f]{12})/.exec((await merged.textContent()) ?? '')?.[1] ?? '';
    expect(mergedCommit).not.toBe('');

    await page.goto(`/app/capabilities/${capability.id}`);
    await expect(page.getByTestId('capability-binding')).toContainText(`Last synced from commit ${mergedCommit} as v2.`);
    await page.getByRole('tab', { name: 'Versions' }).click();
    await expect(page.getByRole('row').filter({ hasText: 'v2' })).toContainText(`${BOUND_PATH} @ ${mergedCommit}`);

    // Unbinding asks first, then leaves the capability unbound.
    await page.getByRole('tab', { name: 'Overview' }).click();
    await page.getByRole('button', { name: 'Unbind' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Unbind' }).click();
    await expect(page.getByRole('form', { name: 'Bind to a repository file' })).toBeVisible();
    await api.dispose();
  });
});
