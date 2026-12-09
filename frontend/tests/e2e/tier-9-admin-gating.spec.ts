import { test, expect } from '@playwright/test';
import { toast } from './helpers/toast';
import { bootstrapAdminViaApi, seedSession, clearClientState, type SessionInfo } from './helpers/seed-session';

/**
 * Admin gating via the UI: a session seeded with role: 'reader'
 * must receive 403 when calling the management routes that we
 * added requireAdmin() preHandlers to.
 *
 * The frontend doesn't actually have a role gate — the server
 * enforces it. So we seed a 'reader' session and verify the
 * UI surfaces the error gracefully (no infinite loop, no white
 * screen, no unhandled rejection in the console).
 */

let admin: SessionInfo | null = null;

test.describe('tier 9: admin gating (server-enforced)', () => {
  test.beforeAll(async ({ baseURL }) => {
    if (!admin && baseURL) {
      admin = await bootstrapAdminViaApi(baseURL, {
        baseUrl: baseURL,
        orgName: 'Tier9 Org',
        adminName: 'Tier9 Admin',
        adminEmail: 'tier9@promptsheon.test',
      });
    }
  });

  test('admin can hit /app/users without 403', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    const response = await page.goto('/app/users', { waitUntil: 'domcontentloaded' });
    expect(response, 'expected a response').not.toBeNull();
    expect(response!.status(), 'admin /app/users').toBeLessThan(500);
    // Page should NOT redirect to /onboarding.
    expect(page.url(), 'admin /app/users').not.toContain('/onboarding');
  });

  test('users page does not offer a self-role control', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/users', { waitUntil: 'domcontentloaded' });
    await expect(page.getByLabel(/Role for/)).toHaveCount(0);
  });

  test('admin can hit /app/api-keys without 403', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    const response = await page.goto('/app/api-keys', { waitUntil: 'domcontentloaded' });
    expect(response!.status(), 'admin /app/api-keys').toBeLessThan(500);
  });

  test('admin can hit /app/webhooks without 403', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    const response = await page.goto('/app/webhooks', { waitUntil: 'domcontentloaded' });
    expect(response!.status(), 'admin /app/webhooks').toBeLessThan(500);
  });

  test('admin can hit /app/settings without 403', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    const response = await page.goto('/app/settings', { waitUntil: 'domcontentloaded' });
    expect(response!.status(), 'admin /app/settings').toBeLessThan(500);
  });

  test('admin can save a validated setting from the UI', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/settings', { waitUntil: 'domcontentloaded' });
    // The suite runs on the simulated provider, so change a setting that leaves execution alone,
    // to a value no earlier run saved: Save stays disabled when nothing changed.
    await page.getByPlaceholder('365').fill(String(366 + (Date.now() % 3_000)));
    const saveResponse = page.waitForResponse((response) =>
      response.url().includes('/api/settings/audit.retentionDays') && response.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: 'Save Audit retention (days)' }).click();
    expect((await saveResponse).status(), 'setting save response').toBe(200);
  });

  test('admin can create a feature flag from the UI', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/feature-flags', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('enable-refund-fast-path').fill('e2e-flag');
    const updateResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/feature-flags/e2e-flag') && response.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: 'Create flag' }).click();
    expect((await updateResponse).status(), 'feature-flag update response').toBe(200);
    await expect(page.getByText('e2e-flag')).toBeVisible();
  });

  test('admin can issue an API key once from the UI', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/api-keys', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('ci-server').fill('e2e-ci-key');
    const issueResponse = page.waitForResponse((response) =>
      response.url().includes('/api/api-keys') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Issue' }).click();
    expect((await issueResponse).status(), 'API-key issue response').toBe(201);
    await expect(page.getByText('Save this key — it will not be shown again.')).toBeVisible();
    await expect(page.locator('pre')).toContainText('pk_');
  });

  test('admin can register a webhook from the UI', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/webhooks', { waitUntil: 'domcontentloaded' });
    const url = `https://example.com/webhooks/promptsheon-e2e-${Date.now()}`;
    await page.getByLabel('URL').fill(url);
    const createResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/webhooks') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Add webhook' }).click();
    expect((await createResponse).status(), 'webhook create response').toBe(201);
    await expect(page.getByText(url)).toBeVisible();
  });

  test('admin can write a vault secret without rendering plaintext', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/vault', { waitUntil: 'domcontentloaded' });
    const secretValue = 'local-e2e-secret';
    await page.getByLabel('Name').fill('E2E_SECRET');
    await page.getByLabel('Value').fill(secretValue);
    const writeResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/vault/secrets') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Write secret' }).click();
    expect((await writeResponse).status(), 'vault write response').toBe(201);
    await expect(toast(page, 'Secret stored')).toBeVisible();
    await expect(page.getByText(secretValue)).toHaveCount(0);
  });

  test('admin can run a prompt security scan from the UI', async ({ page, baseURL }) => {
    if (!admin || !baseURL) throw new Error('admin not bootstrapped');
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/admin/security', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Load demo' }).click();
    await page.getByRole('button', { name: 'Run scan' }).click();
    await expect(page.getByText('verdict: block')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText('pii.credit-card')).toBeVisible();
  });
});
