import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { issueMemberApiKey } from './helpers/e2e-database';

// Tier 28: a change reaches a protected default branch only through an
// approved merge request, and the repository page walks a person through it.
// An admin creates a repository (its `main` is protected: one approval
// required), is refused a direct commit and guided to a new branch, commits a
// file there and opens the merge request; a second member with the approver
// role approves it; the admin merges it, `main` moves to the reviewed commit
// and carries its file.

const FILE_PATH = 'prompts/greeting.md';
const FILE_CONTENT = 'Greet the user by name.';

async function postJson<T>(api: APIRequestContext, apiKey: string, path: string, data: unknown): Promise<T> {
  const response = await api.post(path, { headers: { Authorization: `Bearer ${apiKey}` }, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

async function signIn(page: Page, session: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, session);
}

/** Adds a member with the approver role to the admin's organization and returns their session. */
async function seedApprover(api: APIRequestContext, admin: SessionInfo, stamp: number): Promise<SessionInfo> {
  const email = `approver-${stamp}@promptsheon.test`;
  const user = await postJson<{ id: string; name: string }>(api, admin.apiKey, '/api/users', { email, name: 'Ada Approver', role: 'editor' });
  await postJson(api, admin.apiKey, `/api/orgs/${admin.orgId}/members`, { userId: user.id, role: 'approver' });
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

test.describe('tier 28: protected branch to merged merge request', () => {
  test('a change reaches protected main through a new branch, an approval and a merge', async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    if (!baseURL) throw new Error('E2E base URL is required');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Protect Org ${stamp}`, adminEmail: `protect-${stamp}@promptsheon.test` });
    const api = await request.newContext({ baseURL });
    await postJson(api, admin.apiKey, '/api/workspaces', { name: `protect-ws-${stamp}`, organization: admin.orgName });
    const approver = await seedApprover(api, admin, stamp);

    // The admin creates a repository; new repositories require one approval.
    await signIn(page, admin);
    await page.goto('/app/repos');
    await page.getByRole('button', { name: 'New repository' }).click();
    const repoName = `protected-${stamp}`;
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: /^Name/ }).fill(repoName);
    // The slug is left empty: the server derives it from the name.
    await page.getByRole('button', { name: 'Create repository' }).click();
    await page.getByRole('link', { name: repoName }).click();
    await expect(page).toHaveURL(/\/app\/repos\/[0-9a-f-]{36}$/);
    const repositoryUrl = page.url();

    // main is protected, and the commit form says why and offers a new branch instead.
    await expect(page.getByTestId('branch-protection')).toContainText('main is protected');
    await expect(page.getByTestId('branch-protection')).toContainText('1 approval required');
    const commitForm = page.getByRole('form', { name: 'Stage and commit a file' });
    await commitForm.getByRole('textbox', { name: /^Path/ }).fill(FILE_PATH);
    await commitForm.getByRole('textbox', { name: 'Content' }).fill(FILE_CONTENT);
    await commitForm.getByRole('textbox', { name: /^Commit message/ }).fill('Add greeting prompt');
    const newBranch = commitForm.getByRole('textbox', { name: /^New branch/ });
    await expect(newBranch).toHaveValue('change/prompts-greeting');

    // An invalid branch name is refused before anything is created.
    await newBranch.fill('has spaces');
    await page.getByRole('button', { name: 'Commit to new branch and open merge request' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Use only letters' })).toBeVisible();

    await newBranch.fill('change/greeting');
    await page.getByRole('button', { name: 'Commit to new branch and open merge request' }).click();
    await expect(page).toHaveURL(/\/app\/merge-requests\/[0-9a-f-]+$/);
    const mergeRequestUrl = page.url();
    await expect(page.getByRole('heading', { name: 'Add greeting prompt' })).toBeVisible();
    // The subtitle names the author, not their user id.
    await expect(page.getByText(`change/greeting → main · by ${admin.userName}`)).toBeVisible();
    await expect(page.getByTestId('approval-progress')).toHaveText('0 of 1 required approval');
    await expect(page.getByRole('button', { name: 'Merge into main' })).toBeDisabled();
    // The author cannot review their own change.
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();

    // The approver approves.
    await signIn(page, approver);
    await page.goto(mergeRequestUrl);
    await page.getByLabel('Review comment').fill('Looks right.');
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByTestId('approval-progress')).toHaveText('1 of 1 required approval');

    // The author merges; main moves to the reviewed source commit.
    await signIn(page, admin);
    await page.goto(mergeRequestUrl);
    const merge = page.getByRole('button', { name: 'Merge into main' });
    await expect(merge).toBeEnabled();
    await merge.click();
    const merged = page.getByRole('status').filter({ hasText: 'Merged into main' });
    await expect(merged).toBeVisible();
    const mergedCommit = /at ([0-9a-f]{12})/.exec((await merged.textContent()) ?? '')?.[1];
    expect(mergedCommit, 'the merge names the commit main moved to').toBeTruthy();

    await page.goto(repositoryUrl);
    await page.getByRole('tab', { name: 'Branches' }).click();
    const mainRow = page.getByRole('row').filter({ has: page.getByText('main', { exact: true }) });
    await expect(mainRow).toContainText(mergedCommit ?? '');

    // main, the branch the page opens on, now carries the merged file.
    await page.getByRole('tab', { name: 'Tree' }).click();
    await page.getByText(FILE_PATH).click();
    await expect(page.getByText(FILE_CONTENT)).toBeVisible();
    await api.dispose();
  });
});
