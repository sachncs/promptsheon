import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { issueMemberApiKey } from './helpers/e2e-database';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 38: an eval suite runs datasets through the agent. A suite picks
// datasets of its capability; "Run on datasets" executes the capability's
// current release on every case and grades the answers with the suite,
// writing an ordinary eval run per dataset that the eval list shows and links
// back to the suite. Grading pasted outputs stays, as a second, labelled
// mode. A sealed dataset is run by admins only.
//
// The organization connects no model, so each case's model call ends at once
// as an error and nothing calls Claude: the run is created, linked to its
// dataset, graded and ended without any model output.

/** A dataset run's cases end at once here: no model is reachable with the organization's unset key. */
const RUN_TIMEOUT_MS = 15_000;
const CAPABILITY = 'Greeter';
const DATASET = 'greetings';
const SEALED_DATASET = 'held-out greetings';
const SUITE = 'Greets';
/**
 * How each case ends: its node's model call cannot be made. Alone, the organization has no Anthropic
 * key; after a spec that saved the placeholder key, the replay endpoint has no recording and answers
 * 501. Either way the case is an error naming the node, never an empty answer graded as a miss.
 */
const CASE_ERROR = /evaluation error: node greeter failed: Anthropic (API key missing|responded 501)/;

interface Seeded {
  admin: SessionInfo;
  api: APIRequestContext;
  capabilityId: string;
  datasetId: string;
  releaseId: string;
  suiteId: string;
}

async function postJson<T>(api: APIRequestContext, apiKey: string, path: string, data: unknown, method: 'post' | 'put' = 'post'): Promise<T> {
  const response = await api[method](path, { headers: { Authorization: `Bearer ${apiKey}` }, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/** A release manifest of one node that answers with Claude; its model call fails at once, as the organization has no key. */
function releaseManifest(): string {
  const leaf = {
    id: 'tier-38-manifest',
    version: 1,
    prompt: { systemPrompt: 'Answer in one word.', userTemplate: '{{input}}' },
    model: { provider: 'anthropic', modelId: 'claude-haiku-5-5', temperature: 0, maxTokens: 16 },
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
  };
  return JSON.stringify({
    ...leaf,
    nodes: [{
      id: 'greeter', name: 'Greeter', description: 'Greets back', goal: 'Greet back', manifest: leaf, dependsOn: [],
      preGuardrails: [], postGuardrails: [],
      observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
      hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false },
      retry: { kind: 'constant', maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1_000 },
      conversationManager: { kind: 'sliding-window', windowSize: 20 },
      state: { enabled: false, type: 'stateless' },
      limits: { inputTokens: 1_000, outputTokens: 16, totalTokens: 1_016 },
    }],
  });
}

/** An organization with a capability, a dataset of one case, a staging release and a suite that greets. */
async function seed(baseURL: string | undefined, name: string): Promise<Seeded> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  const key = admin.apiKey;
  const workspace = await postJson<{ id: string }>(api, key, '/api/workspaces', { name: `${name} ${stamp}`, organization: admin.orgName });
  const project = await postJson<{ id: string }>(api, key, '/api/projects', { workspaceId: workspace.id, name: 'Greetings', description: '' });
  const capability = await postJson<{ id: string }>(api, key, '/api/capabilities', { projectId: project.id, name: CAPABILITY, description: '' });
  const dataset = await postJson<{ id: string }>(api, key, '/api/datasets', { capabilityId: capability.id, name: DATASET });
  await postJson(api, key, `/api/datasets/${dataset.id}/cases`, { inputs: JSON.stringify({ input: 'Hello' }), expected: 'Hi there', description: 'greets back' });
  const release = await postJson<{ id: string }>(api, key, '/api/releases', {
    capabilityId: capability.id, capabilityVersion: 1, capabilityVersionId: null, environment: 'staging', manifest: releaseManifest(),
  });
  const suite = await postJson<{ suite: { id: string } }>(api, key, '/api/eval-suites', {
    capabilityId: capability.id,
    name: SUITE,
    initialGraders: [{ name: 'greets', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'Hi', field: 'output' } }],
  });
  return { admin, api, capabilityId: capability.id, datasetId: dataset.id, releaseId: release.id, suiteId: suite.suite.id };
}

async function signIn(page: Page, session: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, session);
}

test.describe('tier 38: suites run datasets through the agent', () => {
  test('a suite picks a dataset and runs the current release on it, writing an eval run the eval list shows', async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seed(baseURL, 'Tier 38 run');
    await signIn(page, seeded.admin);
    await page.goto(`/app/eval/suites/${seeded.suiteId}`);

    // Two modes, each labelled for what it does.
    const datasetMode = page.getByRole('heading', { name: 'Run the agent on datasets' });
    await expect(datasetMode).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Grade pasted outputs' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'v1 · staging (draft)' })).toHaveAttribute('href', `/app/releases/${seeded.releaseId}`);

    // Nothing to run until a dataset is picked and saved.
    const run = page.getByRole('button', { name: 'Run on datasets' });
    await expect(run).toBeDisabled();
    await expect(page.getByText('Pick at least one dataset for the suite to run.')).toBeVisible();
    await page.getByRole('checkbox', { name: DATASET }).check();
    await expect(page.getByText('Save the datasets before running the suite.')).toBeVisible();
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/eval-suites/${seeded.suiteId}/datasets`);
    await page.getByRole('button', { name: 'Save datasets' }).click();
    expect((await saved).ok()).toBeTruthy();
    await expect(run).toBeEnabled();

    const started = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/eval-suites/${seeded.suiteId}/evaluate`);
    await run.click();
    expect((await started).status()).toBe(202);

    // The run is linked to its dataset and ends graded: the case's model call could not be made, so it did not pass.
    const runs = page.getByRole('region', { name: 'Dataset runs' });
    const row = runs.getByRole('listitem').filter({ hasText: DATASET });
    await expect(row).toContainText('0% · 0/1 passed', { timeout: RUN_TIMEOUT_MS });
    await expect(run).toBeEnabled({ timeout: RUN_TIMEOUT_MS });
    await expectNoWcagViolations(page, 'the suite page with a dataset run');

    const listed = await seeded.api.get(`/api/eval-runs?suiteId=${seeded.suiteId}`, { headers: { Authorization: `Bearer ${seeded.admin.apiKey}` } });
    const [evalRun] = (await listed.json()) as Array<{ id: string; source: string; datasetId: string; releaseId: string; status: string; total: number }>;
    expect(evalRun).toMatchObject({ source: 'suite', datasetId: seeded.datasetId, releaseId: seeded.releaseId, status: 'failed', total: 1 });
    // The case is recorded as an error that names why, never as an empty answer that merely failed to match.
    const results = await seeded.api.get(`/api/eval-runs/${evalRun!.id}/results`, { headers: { Authorization: `Bearer ${seeded.admin.apiKey}` } });
    expect((await results.json()) as Array<{ passed: boolean; error: string | null }>).toMatchObject([{ passed: false, error: expect.stringMatching(CASE_ERROR) }]);

    // The eval list shows it, graded by the suite, and opens it.
    await page.goto('/app/eval');
    const listRow = page.getByRole('row').filter({ hasText: DATASET }).first();
    await expect(listRow.getByRole('link', { name: `Suite ${SUITE}` })).toHaveAttribute('href', `/app/eval/suites/${seeded.suiteId}`);
    await expect(listRow.getByRole('link', { name: `${CAPABILITY} v1 · staging` })).toHaveAttribute('href', `/app/releases/${seeded.releaseId}`);
    await listRow.getByRole('link').first().click();
    await expect(page).toHaveURL(new RegExp(`/app/eval/${evalRun!.id}$`));
    await expect(page.getByRole('row').filter({ hasText: 'greets back' })).toContainText(CASE_ERROR);
    await seeded.api.dispose();
  });

  test('a sealed dataset is run by admins only', async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seed(baseURL, 'Tier 38 sealed');
    const key = seeded.admin.apiKey;
    const sealed = await postJson<{ id: string }>(seeded.api, key, '/api/datasets', { capabilityId: seeded.capabilityId, name: SEALED_DATASET, sealed: true });
    await postJson(seeded.api, key, `/api/datasets/${sealed.id}/cases`, { inputs: JSON.stringify({ input: 'Hey' }), expected: 'Hi', description: 'held out' });
    await postJson(seeded.api, key, `/api/eval-suites/${seeded.suiteId}/datasets`, { datasetIds: [seeded.datasetId, sealed.id] }, 'put');

    const stamp = Date.now();
    const email = `editor-${stamp}@promptsheon.test`;
    const user = await postJson<{ id: string; name: string }>(seeded.api, key, '/api/users', { email, name: 'Eddie Editor', role: 'editor' });
    await postJson(seeded.api, key, `/api/orgs/${seeded.admin.orgId}/members`, { userId: user.id, role: 'editor' });
    const editor: SessionInfo = {
      userId: user.id, userName: user.name, userEmail: email, orgId: seeded.admin.orgId, orgName: seeded.admin.orgName,
      apiKey: issueMemberApiKey(user.id, seeded.admin.orgId, 'editor'), completedAt: new Date().toISOString(),
    };

    // The server refuses an editor's run outright, before anything executes.
    const refused = await seeded.api.post(`/api/eval-suites/${seeded.suiteId}/evaluate`, { headers: { Authorization: `Bearer ${editor.apiKey}` }, data: {} });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: 'DATASET_SEALED' } });

    await signIn(page, editor);
    await page.goto(`/app/eval/suites/${seeded.suiteId}`);
    await expect(page.getByRole('checkbox', { name: SEALED_DATASET })).toBeDisabled();
    await expect(page.getByRole('checkbox', { name: SEALED_DATASET })).toBeChecked();
    await expect(page.getByText(`${SEALED_DATASET} is sealed: only an admin can run this suite.`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run on datasets' })).toBeDisabled();
    await expectNoWcagViolations(page, 'the suite page of a sealed dataset, for an editor');
    await seeded.api.dispose();
  });
});
