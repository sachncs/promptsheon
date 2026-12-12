import { expect, test, type Locator, type Page } from '@playwright/test';
import { seedSession, type SessionInfo } from '../e2e/helpers/seed-session';
import { adminApi, visualAdmin, visualIntentId, visualWorkspaceId } from './fixture';

let admin: SessionInfo | null = null;
let intentPath: string | null = null;

/**
 * Content that differs between two runs against identical data: wall-clock
 * times and server-generated ids. Each is masked, never the layout around it.
 */
function dynamicContent(page: Page): Locator[] {
  return [page.locator('time')];
}

/** Waits until the screen has its data, its fonts and no loading indicator. */
async function settle(page: Page): Promise<void> {
  await expect(page.getByRole('main').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForLoadState('networkidle');
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

async function signIn(page: Page): Promise<void> {
  if (!admin) throw new Error('admin not bootstrapped');
  await seedSession(page, admin);
}

test.describe('visual baselines of the key screens', () => {
  test.beforeAll(async ({ baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    admin = await visualAdmin(baseURL);
    const api = await adminApi(baseURL, admin);
    try {
      intentPath = `/app/intents/${await visualIntentId(api, await visualWorkspaceId(api))}`;
    } finally {
      await api.dispose();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  });

  test('landing page', async ({ page }) => {
    await page.goto('/');
    await settle(page);
    await expect(page).toHaveScreenshot('landing.png', { fullPage: true, mask: dynamicContent(page) });
  });

  test('sign in', async ({ page }) => {
    // Without a browser session an installed workspace asks for an
    // administrator API key; that is the product's sign-in screen. The E2E
    // server's bootstrap endpoint also hands out a recovery key, which a
    // production server never does, so strip it to show what visitors see.
    await page.route('**/api/bootstrap/admin', async (route) => {
      const upstream = await route.fetch();
      const body = (await upstream.json()) as { apiKey?: string };
      delete body.apiKey;
      const headers = upstream.headers();
      delete headers['set-cookie'];
      await route.fulfill({ response: upstream, headers, json: body });
    });
    await page.goto('/onboarding');
    await expect(page.getByText('Restore your browser session')).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot('sign-in.png', { fullPage: true, mask: dynamicContent(page) });
  });

  test('control plane dashboard', async ({ page }) => {
    await signIn(page);
    await page.goto('/app');
    await expect(page.getByRole('heading', { name: /capability health/i })).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot('dashboard.png', { fullPage: true, mask: dynamicContent(page) });
  });

  test('intents list', async ({ page }) => {
    await signIn(page);
    await page.goto('/app/intents');
    await expect(page.getByRole('heading', { name: 'Intents in this workspace' })).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot('intents.png', { fullPage: true, mask: dynamicContent(page) });
  });

  test('intent detail', async ({ page }) => {
    if (!intentPath) throw new Error('intent not found');
    await signIn(page);
    await page.goto(intentPath);
    await expect(page.getByRole('heading', { name: 'What we understood' })).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot('intent-detail.png', { fullPage: true, mask: dynamicContent(page) });
  });

  test('autonomy', async ({ page }) => {
    await signIn(page);
    await page.goto('/app/autonomy');
    await expect(page.getByText('No decisions yet')).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot('autonomy.png', { fullPage: true, mask: dynamicContent(page) });
  });

  test('red team', async ({ page }) => {
    await signIn(page);
    await page.goto('/app/red-team');
    await settle(page);
    await expect(page).toHaveScreenshot('red-team.png', { fullPage: true, mask: dynamicContent(page) });
  });
});
