import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { connectReplayedClaude, REPLAYED_CLAUDE_KEY, REPLAYED_CLAUDE_MODEL } from './helpers/claude';

// Tier 40: Settings says whether the model provider is connected. The provider
// card names the provider and model, says the key is stored without ever
// showing it or its vault reference, tests the connection with one model call,
// and replaces the key through the onboarding form.
//
// Every call is answered by the Claude replay endpoint. The test's request is
// onboarding's recorded probe (`ping`, 16 tokens), so a connection test on the
// recorded model succeeds; a model id with no recorded exchange is refused by
// the endpoint with 501, which the card must report as a failure with its reason.

const BACKEND_URL = `http://127.0.0.1:${process.env['PROMPTSHEON_E2E_BACKEND_PORT'] ?? '8081'}`;
/** A priced model id (the platform-prefixed Haiku) no recorded exchange was made with. */
const UNRECORDED_MODEL = `us.anthropic.${REPLAYED_CLAUDE_MODEL}`;

let admin: SessionInfo;
let backend: APIRequestContext;

async function setModel(model: string): Promise<void> {
  const response = await backend.put('/api/settings/llm.model', { headers: { Authorization: `Bearer ${admin.apiKey}` }, data: { value: model } });
  expect(response.ok(), `setting the model: ${await response.text()}`).toBeTruthy();
}

test.describe('tier 40: provider status in settings', () => {
  test.beforeAll(async ({ baseURL }) => {
    if (!baseURL) throw new Error('E2E base URL is required');
    admin = await bootstrapAdminViaApi(baseURL, { orgName: `Provider Org ${Date.now()}` });
    backend = await request.newContext({ baseURL: BACKEND_URL });
    await connectReplayedClaude(backend, BACKEND_URL, admin.apiKey);
  });

  test.afterAll(async () => {
    await backend.dispose();
  });

  test.beforeEach(async ({ page }) => {
    await clearClientState(page);
    await seedSession(page, admin);
  });

  test('names the provider and model, never the key, and a connection test succeeds', async ({ page }) => {
    await page.goto('/app/settings');
    await expect(page.getByRole('heading', { name: 'Model provider' })).toBeVisible();
    await expect(page.getByText('Anthropic', { exact: true })).toBeVisible();
    await expect(page.getByText(REPLAYED_CLAUDE_MODEL, { exact: true })).toBeVisible();
    await expect(page.getByText('Stored encrypted')).toBeVisible();

    const tested = page.waitForResponse((response) => response.url().endsWith('/api/provider/test') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Test connection' }).click();
    expect((await tested).status()).toBe(200);
    await expect(page.getByText(/Connection test succeeded/)).toBeVisible();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByText(/The last call succeeded \(a connection test/)).toBeVisible();

    const content = await page.content();
    expect(content).not.toContain('vault://');
    expect(content).not.toContain(REPLAYED_CLAUDE_KEY);
  });

  test('reports a call the provider refuses as a failure, with the reason', async ({ page }) => {
    await setModel(UNRECORDED_MODEL);
    try {
      await page.goto('/app/settings');
      const tested = page.waitForResponse((response) => response.url().endsWith('/api/provider/test') && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Test connection' }).click();
      const result = (await (await tested).json()) as { outcome: string; errorKind: string; message: string };
      expect(result).toMatchObject({ outcome: 'failed', errorKind: 'unsupported' });
      await expect(page.getByText('Failing', { exact: true })).toBeVisible();
      await expect(page.getByText(/The last call failed \(a connection test, just now\): .*501/)).toBeVisible();
    } finally {
      await setModel(REPLAYED_CLAUDE_MODEL);
    }
  });

  test('replaces the key through the onboarding form, tested before it can be saved', async ({ page }) => {
    await page.goto('/app/settings');
    await page.getByRole('button', { name: 'Replace key' }).click();
    const dialog = page.getByRole('dialog', { name: 'Replace the provider key' });
    await expect(dialog.getByLabel(/model name/i)).toHaveValue(REPLAYED_CLAUDE_MODEL);
    const save = dialog.getByRole('button', { name: 'Save key' });
    await dialog.getByLabel(/api key/i).fill(REPLAYED_CLAUDE_KEY);
    await expect(save).toBeDisabled();

    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText(/Connected · \d+ms/)).toBeVisible();
    const saved = page.waitForResponse((response) => response.url().endsWith('/api/bootstrap/llm') && response.request().method() === 'POST');
    await save.click();
    expect((await saved).status()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Stored encrypted')).toBeVisible();

    const content = await page.content();
    expect(content).not.toContain('vault://');
    expect(content).not.toContain(REPLAYED_CLAUDE_KEY);
  });
});
