import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { toast } from './helpers/toast';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 35: a release's history, a repository file and a run's cost read in
// words. A release's Approvals and Audit tabs name who voted and what they did;
// the Roll back dialog names the release that takes over and asks why. A file
// opened in a repository can be edited from where it is read. Runs are named by
// the capability version they ran and can be sorted by cost, and a run's span
// tree tells its spans' costs apart and marks the most expensive one.
//
// Nothing here calls a model: releases, votes and files are created through the
// API, and the states a fresh organization cannot reach (an active release,
// costed runs) are served by routes the test fulfils.

const CAPABILITY = 'Review tagger';
const VOTE_COMMENT = 'Tags match the review guide.';

interface Seeded {
  admin: SessionInfo;
  api: APIRequestContext;
  headers: { Authorization: string };
}

async function seedAdmin(baseURL: string | undefined, name: string): Promise<Seeded> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminName: 'Dana Admin', adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  return { admin, api, headers: { Authorization: `Bearer ${admin.apiKey}` } };
}

async function signIn(page: Page, admin: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, admin);
}

async function postJson<T>(seeded: Seeded, path: string, data: unknown): Promise<T> {
  const response = await seeded.api.post(path, { headers: seeded.headers, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/** A release manifest the server parses; nothing here runs it. */
function releaseManifest(): string {
  return JSON.stringify({
    id: 'tier-35-manifest',
    version: 2,
    prompt: { systemPrompt: 'Tag the review.', userTemplate: '{{input}}' },
    model: { provider: 'anthropic', modelId: 'claude-haiku-4-5', temperature: 0, maxTokens: 16 },
    runtime: { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: {},
    createdAt: '',
    updatedAt: '',
  });
}

/** A workspace with a capability and a staging release of its version 2. */
async function seedRelease(seeded: Seeded): Promise<{ workspaceId: string; releaseId: string }> {
  const workspace = await postJson<{ id: string }>(seeded, '/api/workspaces', { name: `tier-35 ${Date.now()}`, organization: seeded.admin.orgName });
  const project = await postJson<{ id: string }>(seeded, '/api/projects', { workspaceId: workspace.id, name: 'Reviews', description: '' });
  const capability = await postJson<{ id: string }>(seeded, '/api/capabilities', { projectId: project.id, name: CAPABILITY, description: '' });
  const release = await postJson<{ id: string }>(seeded, '/api/releases', {
    capabilityId: capability.id, capabilityVersion: 2, capabilityVersionId: null, environment: 'staging', manifest: releaseManifest(),
  });
  return { workspaceId: workspace.id, releaseId: release.id };
}

/** One trace run as `GET /api/traces` lists it. */
function traceRun(id: string, costUsd: number, capability: { id: string; name: string; version: number } | null) {
  return {
    id, organizationId: 'org-e2e-35', executionId: null, environment: 'dev', name: `manifest:${id.slice(-12)}`, startTime: '2026-12-16T09:30:00.000Z',
    endTime: '2026-12-16T09:30:01.000Z', status: 'success', totalTokens: 2157, totalCostUsd: costUsd, model: 'claude-haiku-5-5', capability,
  };
}

/** One LLM span of a run. */
function span(traceRunId: string, id: string, name: string, totalTokens: number, costUsd: number) {
  return {
    id, traceRunId, parentSpanId: null, name, kind: 'llm', startTime: `2026-12-16T09:30:00.${id.slice(-3)}Z`, endTime: '2026-12-16T09:30:01.000Z',
    status: 'ok', attributes: {}, model: 'claude-haiku-5-5', promptTokens: null, completionTokens: null, totalTokens, costUsd, inputText: null, outputText: null,
  };
}

test.describe('tier 35: release history, repository edits and run costs read in words', () => {
  test("a release's tabs name each vote and its actor, and the rollback dialog names what takes over and asks why", async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seedAdmin(baseURL, 'Tier 35 release');
    const { releaseId } = await seedRelease(seeded);
    await postJson(seeded, `/api/releases/${releaseId}/approvals`, { decision: 'approve', comment: VOTE_COMMENT });
    await signIn(page, seeded.admin);

    await page.goto(`/app/releases/${releaseId}`);
    await expect(page.getByRole('heading', { level: 1, name: `${CAPABILITY} v2` })).toBeVisible();

    // The Approvals tab names the voter and shows the vote, its time and comment.
    await page.getByRole('tab', { name: 'Approvals' }).click();
    const vote = page.getByRole('tabpanel').getByRole('listitem').filter({ hasText: seeded.admin.userName });
    await expect(vote).toContainText('Approved');
    await expect(vote).toContainText(VOTE_COMMENT);
    await expect(page.getByRole('main')).not.toContainText(seeded.admin.userId);
    await expectNoWcagViolations(page, 'the release approvals tab');

    // The Audit tab lists the vote beside the release's creation, in words and by name.
    await page.getByRole('tab', { name: 'Audit' }).click();
    const lifecycle = page.getByRole('tabpanel');
    await expect(lifecycle.getByText('Voted to approve')).toBeVisible();
    await expect(lifecycle.getByText('Release created')).toBeVisible();
    await expect(lifecycle.getByText(VOTE_COMMENT)).toBeVisible();
    await expect(lifecycle).toContainText(seeded.admin.userName);
    await expect(lifecycle).not.toContainText('release.vote');
    await expect(page.getByRole('main')).not.toContainText(seeded.admin.userId);
    await expectNoWcagViolations(page, 'the release audit tab');

    // A fresh organization cannot promote a release without a model, so the release is served as active
    // and the rollback is answered here; the server's rollback and its preview are covered by its own tests.
    const previousId = '00000000-0000-4000-8000-0000000003f1';
    await page.route((url) => url.pathname === `/api/releases/${releaseId}`, async (route) => {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...(await response.json()), status: 'active' } });
    });
    await page.route((url) => url.pathname === `/api/releases/${releaseId}/rollback-target`, (route) =>
      route.fulfill({ status: 200, json: { releaseId, target: { id: previousId, capabilityVersion: 1, environment: 'staging', status: 'rolled_back' } } }));
    const rollbackBodies: unknown[] = [];
    await page.route((url) => url.pathname === `/api/releases/${releaseId}/rollback`, async (route) => {
      rollbackBodies.push(route.request().postDataJSON());
      const current = await (await seeded.api.get(`/api/releases/${releaseId}`, { headers: seeded.headers })).json() as Record<string, unknown>;
      return route.fulfill({ status: 200, json: {
        rolledBack: { ...current, status: 'rolled_back' },
        reactivated: { ...current, id: previousId, capabilityVersion: 1, status: 'active' },
      } });
    });
    await page.reload();
    await page.getByRole('button', { name: 'Roll back' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('rollback-target')).toContainText(`${CAPABILITY} v1 in staging`);
    await expect(dialog.getByRole('link', { name: `${CAPABILITY} v1` })).toHaveAttribute('href', `/app/releases/${previousId}`);
    await expect(dialog).not.toContainText('most recent active release');
    await expectNoWcagViolations(page, 'the rollback dialog');

    // A rollback without a reason is refused in the dialog; with one, the reason is sent.
    await dialog.getByRole('button', { name: 'Roll back' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Say why this release is rolled back');
    expect(rollbackBodies).toEqual([]);
    await dialog.getByLabel('Reason').fill('Tags drifted from the guide.');
    await dialog.getByRole('button', { name: 'Roll back' }).click();
    await expect(toast(page, 'Rolled back')).toContainText('v1 is active again in staging');
    expect(rollbackBodies).toEqual([{ reason: 'Tags drifted from the guide.' }]);
    await seeded.api.dispose();
  });

  test('a file opened in a repository is edited from its view: the commit form takes its path and content', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 35 repo');
    const workspace = await postJson<{ id: string }>(seeded, '/api/workspaces', { name: `tier-35-repo ${Date.now()}`, organization: seeded.admin.orgName });
    const repository = await postJson<{ id: string }>(seeded, '/api/repos', { workspaceId: workspace.id, name: `prompts-${Date.now()}`, minApprovers: 0 });
    const path = 'prompts/tagger.md';
    const content = 'Tag each review as praise, complaint or question.';
    const staged = await seeded.api.put(`/api/repos/${repository.id}/contents/${encodeURIComponent(path)}?ref=main`, { headers: seeded.headers, data: { path, content, ref: 'main' } });
    expect(staged.ok(), await staged.text()).toBeTruthy();
    await signIn(page, seeded.admin);

    await page.goto(`/app/repos/${repository.id}`);
    // The path cell, not the row's middle, which holds the blob's copy button.
    await page.getByRole('cell', { name: path, exact: true }).click();
    const view = page.getByRole('dialog', { name: path });
    await expect(view).toContainText(content);
    await expect(view).not.toContainText('on the left');
    await expectNoWcagViolations(page, 'the repository file view');

    await view.getByRole('button', { name: 'Edit this file' }).click();
    await expect(view).toBeHidden();
    const form = page.getByRole('form', { name: 'Stage and commit a file' });
    await expect(form.getByRole('textbox', { name: /^Path/ })).toHaveValue(path);
    const contentField = form.getByRole('textbox', { name: 'Content' });
    await expect(contentField).toHaveValue(content);
    await expect(contentField).toBeFocused();
    await seeded.api.dispose();
  });

  test('runs are named by capability version and sort by cost; a run tells its spans apart and marks the most expensive', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 35 traces');
    await signIn(page, seeded.admin);

    const tagger = { id: '00000000-0000-4000-8000-00000000ca01', name: CAPABILITY, version: 2 };
    const cheap = traceRun('00000000-0000-4000-8000-0000000035a1', 0.000215, tagger);
    const dear = traceRun('00000000-0000-4000-8000-0000000035a2', 0.00091, tagger);
    const unnamed = traceRun('00000000-0000-4000-8000-0000000035a3', 0.0001, null);
    const asked: URLSearchParams[] = [];
    await page.route((url) => url.pathname === '/api/traces', (route) => {
      const params = new URL(route.request().url()).searchParams;
      asked.push(params);
      const items = params.get('sort') === 'cost' ? [dear, cheap, unnamed] : [cheap, dear, unnamed];
      return route.fulfill({ status: 200, json: { items, total: items.length } });
    });
    const spans = [
      span(dear.id, '00000000-0000-4000-8000-000000000101', 'llm:tag', 359, 0.000155),
      span(dear.id, '00000000-0000-4000-8000-000000000102', 'llm:verify', 643, 0.000278),
      span(dear.id, '00000000-0000-4000-8000-000000000103', 'llm:drift', 588, 0.000254),
      span(dear.id, '00000000-0000-4000-8000-000000000104', 'llm:check', 567, 0.000223),
    ];
    await page.route((url) => url.pathname === `/api/traces/${dear.id}`, (route) => route.fulfill({ status: 200, json: { run: dear, spans } }));

    await page.goto('/app/traces');
    const runs = page.getByRole('main').getByRole('listitem').getByRole('link');
    await expect(runs).toHaveText([`${CAPABILITY} v2`, `${CAPABILITY} v2`, unnamed.name]);
    await expectNoWcagViolations(page, 'the trace list naming runs by capability');

    await page.getByRole('combobox', { name: 'Sort runs' }).click();
    await page.getByRole('option', { name: 'Most expensive first' }).click();
    await expect.poll(() => asked.some((params) => params.get('sort') === 'cost')).toBe(true);
    await expect(page.getByText('most expensive first.')).toBeVisible();

    await runs.first().click();
    await expect(page).toHaveURL(new RegExp(`/app/traces/${dear.id}$`));
    await expect(page.getByRole('heading', { level: 1 })).toContainText(`${CAPABILITY} v2`);
    const spanRow = (name: string) => page.getByRole('listitem').filter({ hasText: name });
    await expect(spanRow('llm:tag')).toContainText('$0.000155 (17% of run)');
    await expect(spanRow('llm:verify')).toContainText('$0.000278 (31% of run)');
    await expect(spanRow('llm:verify')).toContainText('Most expensive');
    await expect(page.getByText('Most expensive', { exact: true })).toHaveCount(1);
    await expectNoWcagViolations(page, 'the span tree with each span\'s cost');
    await seeded.api.dispose();
  });
});
