import { test, expect } from '@playwright/test';
import { bootstrapAdminViaApi, seedSession, clearClientState, type SessionInfo } from './helpers/seed-session';
import { TIER_ONE_ROUTES } from './helpers/routes';

let cachedSession: SessionInfo | null = null;

test.describe('tier 1: route smoke (authenticated)', () => {
  test.beforeAll(async ({ baseURL }) => {
    if (!cachedSession && baseURL) {
      cachedSession = await bootstrapAdminViaApi(baseURL, {
        orgName: 'Tier1 Org',
        adminName: 'Tier1 Admin',
        adminEmail: 'tier1@promptsheon.test',
      });
    }
  });

  for (const path of TIER_ONE_ROUTES) {
    test(`renders ${path} without a console error`, async ({ page }) => {
      if (!cachedSession) throw new Error('session not bootstrapped');

      // Wipe per-test and seed fresh.
      await clearClientState(page);
      await seedSession(page, cachedSession);

      const consoleErrors: string[] = [];
      const apiFailures: string[] = [];
      page.on('pageerror', (err) => consoleErrors.push(String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('response', (apiResponse) => {
        if (apiResponse.url().includes('/api/') && apiResponse.status() >= 500) {
          apiFailures.push(`${apiResponse.status()} ${apiResponse.request().method()} ${apiResponse.url()}`);
        }
      });

      const response = await page.goto(path, { waitUntil: 'domcontentloaded' });
      expect(response, `expected a response for ${path}`).not.toBeNull();
      const status = response!.status();
      // 404 for deliberately-bad IDs is fine (e.g. /app/executions/test-id);
      // 5xx is not. The page may 200 or 404; the route shell must mount.
      expect(status, `${path} status`).toBeLessThan(500);

      // Filter out React-hydration warnings (dev server) and
      // 401/403/404 from optional API calls the page made before
      // a session token was attached. We don't filter 5xx — that's
      // a real failure.
      const real = consoleErrors.filter(
        (m) => !/hydrat|did not match|Warning:|401|403|404|Failed to load resource/i.test(m),
      );
      expect(real, `console errors on ${path}: ${real.join('\n')}`).toHaveLength(0);
      expect(apiFailures, `API 5xx responses on ${path}: ${apiFailures.join('\n')}`).toHaveLength(0);
    });
  }
});
