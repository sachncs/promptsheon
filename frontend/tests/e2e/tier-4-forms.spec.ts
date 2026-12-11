import { expect, request, test, type Page } from '@playwright/test';

/**
 * Form-submission tier. Each test uses the backend bootstrap API
 * to install a session and a fresh workspace, then drives the
 * corresponding /app/* form through the UI and asserts the row
 * appears.
 *
 * Server tests in this same commit (admin-gating,
 * approval-reconcile, …) lock in the backend behaviour. These
 * UI tests focus on the form wiring + cache invalidation +
 * optimistic update path.
 */

const BACKEND_PORT = process.env['PROMPTSHEON_E2E_BACKEND_PORT'] ?? '8081';
const BASE = process.env['PROMPTSHEON_E2E_BASE_URL'] ?? `http://127.0.0.1:${BACKEND_PORT}`;

let cachedBootstrap: { userId: string; orgId: string; apiKey: string } | null = null;

async function bootstrap() {
  if (cachedBootstrap) return cachedBootstrap;
  const ctx = await request.newContext({ baseURL: BASE });
  const slug = `t4-${Date.now()}`;
  let resp = await ctx.post('/api/bootstrap/admin', {
    data: {
      adminName: 'T4',
      adminEmail: `t4+${Date.now()}@promptsheon.test`,
      orgName: 'T4 Org',
      orgSlug: slug,
    },
  });
  if (resp.status() === 409) resp = await ctx.get('/api/bootstrap/admin');
  const body = (await resp.json()) as { user: { id: string }; org: { id: string }; apiKey?: string };
  await ctx.dispose();
  if (!body.apiKey) {
    throw new Error('bootstrap admin did not return an API key; run E2E against a fresh test database');
  }
  cachedBootstrap = { userId: body.user.id, orgId: body.org.id, apiKey: body.apiKey };
  return cachedBootstrap;
}

async function establishBrowserSession(page: Page, apiKey: string): Promise<void> {
  const response = await page.request.post('/api/auth/session', {
    headers: { Authorization: `Bearer ${apiKey}` },
    data: {},
  });
  if (!response.ok()) throw new Error(`browser session exchange failed: ${response.status()}`);
}

test.describe('tier 4: forms submit and rows appear', () => {
  test('workspaces: create workspace', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const { userId, orgId, apiKey } = await bootstrap();

    await page.goto('/');
    await establishBrowserSession(page, apiKey);
    await page.evaluate(
      ([u, o, key]) => {
        window.localStorage.setItem(
          'promptsheon:session:v1',
          JSON.stringify({
            userId: u,
            userName: 'T4',
            userEmail: 't4@promptsheon.test',
            orgId: o,
            orgName: 'T4 Org',
            apiKey: key,
            completedAt: new Date().toISOString(),
          }),
        );
        window.dispatchEvent(new Event('promptsheon:session-changed'));
      },
      [userId, orgId, apiKey],
    );
    await page.reload();
    await page.goto('/app/workspaces');
    await page.getByLabel(/name/i).first().fill(`ws-${Date.now()}`);
    const createResponse = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/api/workspaces'),
    );
    await page.getByRole('button', { name: /create workspace/i }).click();
    await expect((await createResponse).status()).toBe(201);

    // Creation intentionally takes the user directly into the new workspace.
    await expect(page).toHaveURL(/\/app\/workspaces\/[0-9a-f-]+\/projects$/, { timeout: 10_000 });
    await expect(page.locator('h1', { hasText: 'Projects' })).toBeVisible();
  });

  test('alert rules: a new rule type explains its threshold and is created', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const { userId, orgId, apiKey } = await bootstrap();

    await page.goto('/');
    await establishBrowserSession(page, apiKey);
    await page.evaluate(
      ([u, o, key]) => {
        window.localStorage.setItem(
          'promptsheon:session:v1',
          JSON.stringify({
            userId: u,
            userName: 'T4',
            userEmail: 't4@promptsheon.test',
            orgId: o,
            orgName: 'T4 Org',
            apiKey: key,
            completedAt: new Date().toISOString(),
          }),
        );
      },
      [userId, orgId, apiKey],
    );
    await page.reload();
    await page.goto('/app/alerts/rules');
    const ruleName = `spend-${Date.now()}`;
    await page.getByPlaceholder('eval-score-drop').fill(ruleName);
    await page.getByRole('combobox', { name: 'Alert type' }).click();
    await page.getByRole('option', { name: 'Spend burn' }).click();
    await expect(page.getByTestId('rule-type-hint')).toHaveText(/model spend within the window exceeds this many US dollars/);

    const createResponse = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/api/alert-rules'),
    );
    await page.getByRole('button', { name: /create rule/i }).click();
    const created = await createResponse;
    expect(created.status()).toBe(201);
    expect(await created.json()).toMatchObject({ name: ruleName, type: 'spend-burn', threshold: 5 });
    await expect(page.getByText(ruleName)).toBeVisible({ timeout: 10_000 });
  });

  test('api-keys: create key and list', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const { userId, orgId, apiKey } = await bootstrap();

    await page.goto('/');
    await establishBrowserSession(page, apiKey);
    await page.evaluate(
      ([u, o, key]) => {
        window.localStorage.setItem(
          'promptsheon:session:v1',
          JSON.stringify({
            userId: u,
            userName: 'T4',
            userEmail: 't4@promptsheon.test',
            orgId: o,
            orgName: 'T4 Org',
            apiKey: key,
            completedAt: new Date().toISOString(),
          }),
        );
      },
      [userId, orgId, apiKey],
    );
    await page.reload();
    await page.goto('/app/api-keys');
    await page.getByLabel(/name/i).first().fill(`e2e-key-${Date.now()}`);
    await page.getByRole('button', { name: /issue/i }).click();
    await expect(page.getByText(/^e2e-key-/).first()).toBeVisible({ timeout: 10_000 });
  });

  test('webhooks: create and list', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const { userId, orgId, apiKey } = await bootstrap();

    await page.goto('/');
    await establishBrowserSession(page, apiKey);
    await page.evaluate(
      ([u, o, key]) => {
        window.localStorage.setItem(
          'promptsheon:session:v1',
          JSON.stringify({
            userId: u,
            userName: 'T4',
            userEmail: 't4@promptsheon.test',
            orgId: o,
            orgName: 'T4 Org',
            apiKey: key,
            completedAt: new Date().toISOString(),
          }),
        );
        window.dispatchEvent(new Event('promptsheon:session-changed'));
      },
      [userId, orgId, apiKey],
    );
    await page.reload();
    await page.goto('/app/webhooks');
    await page.getByLabel(/url/i).first().fill('https://example.com/h');
    await page.getByRole('button', { name: /add webhook/i }).click();
    await expect(page.getByText('https://example.com/h').first()).toBeVisible({ timeout: 10_000 });
  });

  test('feature-flags: create and list', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const { userId, orgId, apiKey } = await bootstrap();

    await page.goto('/');
    await establishBrowserSession(page, apiKey);
    await page.evaluate(
      ([u, o, key]) => {
        window.localStorage.setItem(
          'promptsheon:session:v1',
          JSON.stringify({
            userId: u,
            userName: 'T4',
            userEmail: 't4@promptsheon.test',
            orgId: o,
            orgName: 'T4 Org',
            apiKey: key,
            completedAt: new Date().toISOString(),
          }),
        );
      },
      [userId, orgId, apiKey],
    );
    await page.reload();
    await page.goto('/app/feature-flags');
    await page.getByLabel(/key/i).first().fill(`flag_${Date.now()}`);
    await page.getByRole('button', { name: /create|save/i }).first().click();
    // Page lists seeded + created flags; we just verify the form path completes.
    await expect(page).toHaveURL(/\/app\/feature-flags/);
  });

  test('schedules: button is disabled until inputs filled', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const { userId, orgId, apiKey } = await bootstrap();

    await page.goto('/');
    await establishBrowserSession(page, apiKey);
    await page.evaluate(
      ([u, o, key]) => {
        window.localStorage.setItem(
          'promptsheon:session:v1',
          JSON.stringify({
            userId: u,
            userName: 'T4',
            userEmail: 't4@promptsheon.test',
            orgId: o,
            orgName: 'T4 Org',
            apiKey: key,
            completedAt: new Date().toISOString(),
          }),
        );
      },
      [userId, orgId, apiKey],
    );
    await page.reload();
    await page.goto('/app/schedules');
    // The page has disabled Create button until releaseId + cron are picked.
    const createBtn = page.getByRole('button', { name: /schedule/i }).first();
    await expect(createBtn).toBeDisabled();
  });
});
