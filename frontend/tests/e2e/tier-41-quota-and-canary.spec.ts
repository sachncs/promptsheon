import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 41: a person's quota states its per-run cap and what their runs in
// flight hold; a canary's release page states its live sample rate and its
// live-traffic comparison with the stable release, and its rule form sets the
// sample rate.
//
// Nothing here calls a model. Quotas are created through the API and the form;
// the comparison is the server's own answer for the release. A fresh
// organization cannot promote a release to canary without a model, so the
// release is served as a canary and the rule save is answered here; the
// server's rule route and live scoring are covered by its own tests.

interface Seeded {
  admin: SessionInfo;
  api: APIRequestContext;
  headers: { Authorization: string };
}

async function seedAdmin(baseURL: string | undefined, name: string): Promise<Seeded> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}` });
  const api = await request.newContext({ baseURL });
  return { admin, api, headers: { Authorization: `Bearer ${admin.apiKey}` } };
}

async function postJson<T>(seeded: Seeded, path: string, data: unknown): Promise<T> {
  const response = await seeded.api.post(path, { headers: seeded.headers, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

async function signIn(page: Page, admin: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, admin);
}

/** A release manifest the server parses; nothing here runs it. */
function releaseManifest(): string {
  return JSON.stringify({
    id: 'tier-41-manifest',
    version: 2,
    prompt: { systemPrompt: 'Tag the review.', userTemplate: '{{input}}' },
    model: { provider: 'anthropic', modelId: 'claude-haiku-4-5', temperature: 0, maxTokens: 16 },
    runtime: { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: ['exact'], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: {},
    createdAt: '',
    updatedAt: '',
  });
}

test.describe('tier 41: per-run quota caps and live-traffic canary judgement', () => {
  test('a quota states its per-run cap and that nothing is held, and the form sets the cap', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 41 quota');
    await postJson(seeded, '/api/admin/user-quotas', {
      organizationId: seeded.admin.orgId, userId: seeded.admin.userId, label: 'Default cap', dailyRuns: 10, dailyTokens: 1_000, dailyCostMicros: 2_000_000, enabled: true,
    });
    await signIn(page, seeded.admin);

    await page.goto('/app/admin/quotas');
    const existing = page.getByRole('listitem').filter({ hasText: 'Default cap' });
    await expect(existing.getByTestId('quota-run-cap')).toHaveText('25% per run: 250 tokens, $0.50 · nothing held by runs in flight');

    // A cap outside 1-100 is refused before it is sent.
    await page.getByLabel('User ID').fill('someone-else');
    await page.getByLabel('Label').fill('Half per run');
    await page.getByLabel('Daily cost (microdollars)').fill('1000000');
    await page.getByLabel('Per-run cap (percent)').fill('150');
    await expect(page.getByText('Enter a whole percent from 1 to 100, or leave it blank.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add quota' })).toBeDisabled();

    await page.getByLabel('Per-run cap (percent)').fill('50');
    const created = page.waitForRequest((sent) => sent.url().endsWith('/api/admin/user-quotas') && sent.method() === 'POST');
    await page.getByRole('button', { name: 'Add quota' }).click();
    expect((await created).postDataJSON()).toMatchObject({ runCapPercent: 50, dailyCostMicros: 1_000_000 });
    const added = page.getByRole('listitem').filter({ hasText: 'Half per run' });
    await expect(added.getByTestId('quota-run-cap')).toHaveText('50% per run: $0.50 · nothing held by runs in flight');
    await expectNoWcagViolations(page, 'the quotas page');
  });

  test("a canary's page states its live sample rate and the server's live comparison, and the rule form sets the rate", async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seedAdmin(baseURL, 'Tier 41 canary');
    const workspace = await postJson<{ id: string }>(seeded, '/api/workspaces', { name: `tier-41 ${Date.now()}`, organization: seeded.admin.orgName });
    const project = await postJson<{ id: string }>(seeded, '/api/projects', { workspaceId: workspace.id, name: 'Reviews', description: '' });
    const capability = await postJson<{ id: string }>(seeded, '/api/capabilities', { projectId: project.id, name: 'Review tagger', description: '' });
    const release = await postJson<{ id: string }>(seeded, '/api/releases', {
      capabilityId: capability.id, capabilityVersion: 2, capabilityVersionId: null, environment: 'staging', manifest: releaseManifest(),
    });

    // The comparison the page shows is the server's answer: a canary with no scored live runs yet.
    const live = await seeded.api.get(`/api/releases/${release.id}/canary-live`, { headers: seeded.headers });
    expect(live.status()).toBe(200);
    expect(await live.json()).toMatchObject({ canaryReleaseId: release.id, sampleRate: 0.05, decision: 'insufficient-baseline' });

    let sampleRate: number | null = null;
    let savedRule: unknown = null;
    await signIn(page, seeded.admin);
    await page.route((url) => url.pathname === `/api/releases/${release.id}`, async (route) => {
      const stored = await (await seeded.api.get(`/api/releases/${release.id}`, { headers: seeded.headers })).json() as Record<string, unknown>;
      await route.fulfill({ json: { ...stored, status: 'canary', canaryPercent: 10, canaryLiveSampleRate: sampleRate } });
    });
    await page.route((url) => url.pathname === `/api/releases/${release.id}/canary-rule`, async (route) => {
      savedRule = route.request().postDataJSON();
      sampleRate = (savedRule as { liveSampleRate: number | null }).liveSampleRate;
      const stored = await (await seeded.api.get(`/api/releases/${release.id}`, { headers: seeded.headers })).json() as Record<string, unknown>;
      await route.fulfill({ json: { ...stored, status: 'canary', canaryPercent: 10, canaryLiveSampleRate: sampleRate } });
    });

    await page.goto(`/app/releases/${release.id}`);
    await page.getByRole('tab', { name: 'Canary' }).click();
    await expect(page.getByTestId('canary-live-sample-rate')).toHaveText('5% (default)');
    const comparison = page.getByTestId('canary-live');
    await expect(comparison.getByRole('heading', { name: 'Live traffic against the stable release' })).toBeVisible();
    await expect(comparison).toContainText('Too few samples to compare');
    await expect(comparison).toContainText('5% of live runs scored, since the canary started');
    await expect(comparison).toContainText('none scored yet');
    await expectNoWcagViolations(page, 'the canary tab');

    await page.getByRole('button', { name: /^Canary 10%/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Canary rule' });
    await dialog.getByLabel('Live sample (percent)').fill('150');
    await dialog.getByRole('button', { name: 'Save rule' }).click();
    await expect(dialog.getByText(/Enter a share from 0 to 100 percent/)).toBeVisible();
    expect(savedRule).toBeNull();

    await dialog.getByLabel('Live sample (percent)').fill('12.5');
    await dialog.getByRole('button', { name: 'Save rule' }).click();
    await expect(dialog).toBeHidden();
    expect(savedRule).toMatchObject({ percent: 10, liveSampleRate: 0.125 });
    await expect(page.getByTestId('canary-live-sample-rate')).toHaveText('12.5%');
  });
});
