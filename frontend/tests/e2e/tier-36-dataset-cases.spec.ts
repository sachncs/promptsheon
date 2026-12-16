import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { toast } from './helpers/toast';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 36: a dataset's cases can be edited in place, and an eval run names the
// dataset it scored. Editing a case opens the case form prefilled with the case
// as stored and saves it where it was; a refused save says so. The eval run
// page names its dataset, marks a sealed one and links to the dataset's cases,
// never showing the dataset's id.
//
// The organization connects no model, so a release evaluation's cases end at
// once, as errors, and nothing calls Claude.

/** A release evaluation's cases end at once here: no model is reachable with the organization's unset key. */
const EVALUATION_TIMEOUT_MS = 15_000;
const OPEN_DATASET = 'greetings';
const SEALED_DATASET = 'held-out greetings';
const CASE_INPUTS = JSON.stringify({ input: 'Hello' });

interface Seeded {
  admin: SessionInfo;
  api: APIRequestContext;
  headers: { Authorization: string };
}

interface SeededRelease {
  capabilityId: string;
  releaseId: string;
  openDatasetId: string;
  sealedDatasetId: string;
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

/** A release manifest the server parses; its one model call fails at once, as the organization has no key. */
function releaseManifest(): string {
  return JSON.stringify({
    id: 'tier-36-manifest',
    version: 1,
    prompt: { systemPrompt: 'Answer in one word.', userTemplate: '{{input}}' },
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

/** A capability with an open and a sealed dataset of one case each and a staging release, created through the API. */
async function seedRelease(seeded: Seeded): Promise<SeededRelease> {
  const workspace = await postJson<{ id: string }>(seeded, '/api/workspaces', { name: `tier-36 ${Date.now()}`, organization: seeded.admin.orgName });
  const project = await postJson<{ id: string }>(seeded, '/api/projects', { workspaceId: workspace.id, name: 'Greetings', description: '' });
  const capability = await postJson<{ id: string }>(seeded, '/api/capabilities', { projectId: project.id, name: 'Greeter', description: '' });
  const open = await postJson<{ id: string }>(seeded, '/api/datasets', { capabilityId: capability.id, name: OPEN_DATASET });
  const sealed = await postJson<{ id: string }>(seeded, '/api/datasets', { capabilityId: capability.id, name: SEALED_DATASET, sealed: true });
  await postJson(seeded, `/api/datasets/${open.id}/cases`, { inputs: CASE_INPUTS, expected: 'Hi', description: 'greets back' });
  await postJson(seeded, `/api/datasets/${sealed.id}/cases`, { inputs: CASE_INPUTS, expected: 'Hi', description: 'held out' });
  const release = await postJson<{ id: string }>(seeded, '/api/releases', {
    capabilityId: capability.id, capabilityVersion: 1, capabilityVersionId: null, environment: 'staging', manifest: releaseManifest(),
  });
  return { capabilityId: capability.id, releaseId: release.id, openDatasetId: open.id, sealedDatasetId: sealed.id };
}

test.describe('tier 36: editable dataset cases and the dataset an eval run scored', () => {
  test('a case is edited in place through its prefilled form, and a refused save says so', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 36 edit');
    const { capabilityId, openDatasetId } = await seedRelease(seeded);
    await signIn(page, seeded.admin);

    await page.goto(`/app/capabilities/${capabilityId}/datasets`);
    await page.getByRole('button', { name: OPEN_DATASET, exact: true }).click();
    await page.getByRole('button', { name: 'Edit case 1' }).click();

    await expect(page.getByText(`Edit case 1 of ${OPEN_DATASET}`)).toBeVisible();
    const inputs = page.getByLabel('Inputs (JSON object)');
    await expect(inputs).toHaveValue(CASE_INPUTS);
    await expect(inputs).toBeFocused();
    await expect(page.getByLabel('Expected answer (text or JSON)')).toHaveValue('Hi');
    await expect(page.getByLabel('Description (optional)')).toHaveValue('greets back');
    await expectNoWcagViolations(page, 'the datasets page editing a case');

    // A save the server refuses leaves the form open on the edit and says why.
    await page.route((url) => url.pathname.startsWith(`/api/datasets/${openDatasetId}/cases/`), (route) => (
      route.request().method() === 'PUT'
        ? route.fulfill({ status: 403, json: { error: { code: 'DATASET_SEALED', message: 'only admins may change a sealed dataset' } } })
        : route.fallback()
    ), { times: 1 });
    await page.getByLabel('Expected answer (text or JSON)').fill('Hello there');
    await page.getByRole('button', { name: 'Save case' }).click();
    await expect(toast(page, 'Update case failed')).toContainText('only admins may change a sealed dataset');
    await expect(page.getByText(`Edit case 1 of ${OPEN_DATASET}`)).toBeVisible();

    const saved = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith(`/api/datasets/${openDatasetId}/cases/`));
    await page.getByRole('button', { name: 'Save case' }).click();
    expect((await saved).ok()).toBeTruthy();
    await expect(toast(page, 'Case 1 updated')).toBeVisible();
    // The form returns to adding a case, and the case reads as saved, still first.
    await expect(page.getByText(`Add a case to ${OPEN_DATASET}`)).toBeVisible();
    const row = page.getByRole('row').filter({ hasText: 'greets back' });
    await expect(row).toContainText('Hello there');
    await expect(row.getByRole('cell').first()).toHaveText('1');

    const stored = await seeded.api.get(`/api/datasets/${openDatasetId}/cases`, { headers: seeded.headers });
    expect(((await stored.json()) as { items: Array<{ expected: string }> }).items.map((item) => item.expected)).toEqual(['Hello there']);
    await seeded.api.dispose();
  });

  test('an eval run names the dataset it scored, marks a sealed one and links to its cases', async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seedAdmin(baseURL, 'Tier 36 run');
    const { capabilityId, releaseId, openDatasetId, sealedDatasetId } = await seedRelease(seeded);
    await postJson(seeded, `/api/releases/${releaseId}/evaluate`, {});
    // The evaluation creates its runs in the background; wait until a run of each dataset exists and has ended.
    let runs: Array<{ id: string; datasetId: string; status: string }> = [];
    await expect.poll(async () => {
      const response = await seeded.api.get(`/api/eval-runs?releaseId=${releaseId}`, { headers: seeded.headers });
      runs = (await response.json()) as typeof runs;
      const datasets = new Set(runs.map((run) => run.datasetId));
      return datasets.has(openDatasetId) && datasets.has(sealedDatasetId) && runs.every((run) => run.status !== 'running');
    }, { timeout: EVALUATION_TIMEOUT_MS }).toBe(true);
    const runOf = (datasetId: string) => runs.find((run) => run.datasetId === datasetId)!.id;
    await signIn(page, seeded.admin);

    await page.goto(`/app/eval/${runOf(sealedDatasetId)}`);
    const sealedLink = page.getByRole('link', { name: SEALED_DATASET });
    await expect(sealedLink).toHaveAttribute('href', `/app/capabilities/${capabilityId}/datasets?dataset=${sealedDatasetId}`);
    await expect(page.getByText('Sealed', { exact: true })).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText(sealedDatasetId.slice(0, 12));
    await expectNoWcagViolations(page, 'the eval run page naming its sealed dataset');

    await page.goto(`/app/eval/${runOf(openDatasetId)}`);
    const openLink = page.getByRole('link', { name: OPEN_DATASET });
    await expect(openLink).toBeVisible();
    await expect(page.getByText('Sealed', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('main')).not.toContainText(openDatasetId.slice(0, 12));

    // The link opens the capability's Datasets page on that dataset's cases.
    await openLink.click();
    await expect(page).toHaveURL(new RegExp(`/app/capabilities/${capabilityId}/datasets\\?dataset=${openDatasetId}$`));
    await expect(page.getByText(`Cases of ${OPEN_DATASET}`)).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'greets back' })).toBeVisible();
    await seeded.api.dispose();
  });
});
