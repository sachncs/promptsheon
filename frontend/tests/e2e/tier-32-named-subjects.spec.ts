import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { toast } from './helpers/toast';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 32: the console names what a person is looking at and offers the next
// step where they look for it. A release page names its capability, links it
// and evaluates the release; an approval page names the release's maker; eval
// run lists name the release and dataset; a run's results show each case's
// input and expected answer; a new case starts from what the agent reads. The
// trace list narrows to an alert's window, opens a run without pressing its
// copy button, and reports a copy the browser refuses.
//
// The organization connects no model, so a release evaluation's cases end at
// once, as errors, and nothing calls Claude.

/** A release evaluation's cases end at once here: no model is reachable with the organization's unset key. */
const EVALUATION_TIMEOUT_MS = 15_000;
const CAPABILITY = 'Greeter';
const DATASET = 'first';
const CASE_INPUTS = JSON.stringify({ input: 'Hello' });
const CASE_EXPECTED = 'Hi there';
/**
 * How each case ends: its node's model call cannot be made. Alone, the organization has no Anthropic
 * key; after a spec that saved the placeholder key, the replay endpoint has no recording and answers
 * 501. Either way the case is an error naming the node, never an empty answer graded as a miss.
 */
const CASE_ERROR = /evaluation error: node greeter failed: Anthropic (API key missing|responded 501)/;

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

/** A release manifest of one node that answers with Claude; its model call fails at once, as the organization has no key. */
function releaseManifest(): string {
  const leaf = {
    id: 'tier-32-manifest',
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

/** A capability with one dataset of one case and a staging release of it, created through the API. */
async function seedRelease(seeded: Seeded): Promise<{ capabilityId: string; releaseId: string }> {
  const workspace = await postJson<{ id: string }>(seeded, '/api/workspaces', { name: `tier-32 ${Date.now()}`, organization: seeded.admin.orgName });
  const project = await postJson<{ id: string }>(seeded, '/api/projects', { workspaceId: workspace.id, name: 'Greetings', description: '' });
  const capability = await postJson<{ id: string }>(seeded, '/api/capabilities', { projectId: project.id, name: CAPABILITY, description: '' });
  const dataset = await postJson<{ id: string }>(seeded, '/api/datasets', { capabilityId: capability.id, name: DATASET });
  await postJson(seeded, `/api/datasets/${dataset.id}/cases`, { inputs: CASE_INPUTS, expected: CASE_EXPECTED, description: 'greets back' });
  const release = await postJson<{ id: string }>(seeded, '/api/releases', {
    capabilityId: capability.id, capabilityVersion: 1, capabilityVersionId: null, environment: 'staging', manifest: releaseManifest(),
  });
  return { capabilityId: capability.id, releaseId: release.id };
}

/** One trace run as `GET /api/traces` lists it. */
function traceRun(id: string) {
  return {
    id, organizationId: 'org-e2e-32', executionId: 'exec-e2e-32-0123456789', environment: 'dev', name: 'manifest:abc123', startTime: '2026-12-14T09:30:00.000Z',
    endTime: '2026-12-14T09:30:01.000Z', status: 'success', totalTokens: 120, totalCostUsd: 0.0002, model: 'claude-haiku-5-5',
  };
}

test.describe('tier 32: named subjects and next steps', () => {
  test('a release page names and links its capability and evaluates the release; the runs name what they evaluated', async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seedAdmin(baseURL, 'Tier 32 release');
    const { capabilityId, releaseId } = await seedRelease(seeded);
    await signIn(page, seeded.admin);

    await page.goto(`/app/releases/${releaseId}`);
    await expect(page.getByRole('heading', { level: 1, name: `${CAPABILITY} v1` })).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText(capabilityId);
    await expect(page.getByRole('link', { name: `Open ${CAPABILITY}` })).toHaveAttribute('href', `/app/capabilities/${capabilityId}`);
    await expect(page.getByRole('link', { name: 'Evaluation runs' })).toHaveAttribute('href', `/app/capabilities/${capabilityId}/eval`);
    await expect(page.getByLabel('Promotion checks')).toContainText('Passing evaluation');

    const evaluated = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/releases/${releaseId}/evaluate`);
    await page.getByRole('button', { name: 'Evaluate release' }).click();
    expect((await evaluated).ok()).toBeTruthy();
    await expect(toast(page, 'Release evaluation started')).toBeVisible();
    // The evaluation creates its runs in the background; wait until they exist and have ended.
    await expect.poll(async () => {
      const response = await seeded.api.get(`/api/eval-runs?releaseId=${releaseId}`, { headers: seeded.headers });
      const runs = (await response.json()) as Array<{ status: string }>;
      return runs.length > 0 && runs.every((run) => run.status !== 'running');
    }, { timeout: EVALUATION_TIMEOUT_MS }).toBe(true);
    // While the evaluation runs the button reads "Evaluating…"; it is offered again once the run ends.
    await expect(page.getByRole('button', { name: 'Evaluate release' })).toBeEnabled({ timeout: EVALUATION_TIMEOUT_MS });
    await expectNoWcagViolations(page, 'the release page with its evaluate action');

    // The approval page names the release's maker, not their user id.
    await page.goto(`/app/approvals/${releaseId}`);
    await expect(page.getByText(`created by ${seeded.admin.userName}`)).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText(seeded.admin.userId);

    // The eval list names the release and the dataset.
    await page.goto('/app/eval');
    // An evaluation may leave several runs of the dataset (one per attempt); each names the same release.
    const row = page.getByRole('row').filter({ hasText: DATASET }).first();
    await expect(row.getByRole('link', { name: `${CAPABILITY} v1 · staging` })).toHaveAttribute('href', `/app/releases/${releaseId}`);
    await expect(page.getByRole('main')).not.toContainText(releaseId);

    // The capability's Evaluations page tells a release evaluation's runs apart by dataset.
    await page.goto(`/app/capabilities/${capabilityId}/eval`);
    await expect(page.getByRole('row').filter({ hasText: DATASET }).first().getByRole('link', { name: 'v1 · staging' })).toBeVisible();

    // A run's results show each case's input and expected answer next to the agent's.
    await page.goto('/app/eval');
    await row.getByRole('link').first().click();
    await expect(page).toHaveURL(/\/app\/eval\/[0-9a-f-]{36}$/);
    const caseRow = page.getByRole('row').filter({ hasText: 'greets back' });
    await expect(caseRow).toContainText(CASE_INPUTS);
    await expect(caseRow).toContainText(CASE_EXPECTED);
    // The case is recorded as an error that names why, never as an empty answer graded as a miss.
    await expect(caseRow).toContainText(CASE_ERROR);
    await expectNoWcagViolations(page, 'the eval run page with case inputs and expected answers');
    await seeded.api.dispose();
  });

  test('a new case of a capability that declares nothing about its inputs starts empty and says what to write', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 32 dataset');
    const { capabilityId } = await seedRelease(seeded);
    await signIn(page, seeded.admin);

    await page.goto(`/app/capabilities/${capabilityId}/datasets`);
    await page.getByRole('button', { name: DATASET, exact: true }).click();
    const inputs = page.getByLabel('Inputs (JSON object)');
    await expect(inputs).toHaveValue('');
    await expect(page.getByText(/declares no input schema and has no run to copy the fields from/)).toBeVisible();
    await expect(inputs).toHaveAccessibleDescription(/Write the JSON object the agent is run on/);
    await seeded.api.dispose();
  });

  test('the trace list narrows to an alert window, opens a run without copying, and reports a refused copy', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 32 traces');
    await signIn(page, seeded.admin);
    // The browser refuses every copy, as it did in the walk.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError')) },
      });
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    const run = traceRun('00000000-0000-4000-8000-0000000000e3');
    const asked: URLSearchParams[] = [];
    await page.route((url) => url.pathname === '/api/traces', (route) => {
      asked.push(new URL(route.request().url()).searchParams);
      return route.fulfill({ status: 200, json: { items: [run], total: 1 } });
    });
    await page.route((url) => url.pathname === `/api/traces/${run.id}`, (route) => route.fulfill({ status: 200, json: { run, spans: [] } }));

    const from = '2026-12-14T09:00:00.000Z';
    const to = '2026-12-14T10:00:00.000Z';
    await page.goto(`/app/traces?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    await expect(page.getByText('Runs in the alert window')).toBeVisible();
    await expect.poll(() => asked.some((params) => params.get('fromTime') === from && params.get('toTime') === to)).toBe(true);
    await expect(page.getByRole('link', { name: 'Show every run' })).toHaveAttribute('href', '/app/traces');
    // The copy button is its own control, not inside the run's link.
    await expect(page.getByRole('link', { name: run.name })).not.toContainText('exec-e2e-32');
    await expectNoWcagViolations(page, 'the trace list narrowed to an alert window');

    await page.getByRole('button', { name: /^Copy hash exec-e2e-32/ }).click();
    await expect(toast(page, 'Copy failed')).toContainText('exec-e2e-32-0123456789');
    await expect(page).toHaveURL(/\/app\/traces\?/);

    await page.getByRole('link', { name: run.name }).click();
    await expect(page).toHaveURL(new RegExp(`/app/traces/${run.id}$`));
    expect(pageErrors).toEqual([]);
    await seeded.api.dispose();
  });
});
