import { expect, test, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, seedSession, type SessionInfo } from './helpers/seed-session';
import { TIER_ONE_ROUTES } from './helpers/routes';
import { expectNoWcagViolations } from './helpers/axe';

/** The colour schemes the product ships. */
const COLOR_SCHEMES = ['light', 'dark'] as const;

let session: SessionInfo | null = null;

/** Waits until the route has painted its main landmark and finished its first data requests. */
async function settle(page: Page): Promise<void> {
  await expect(page.getByRole('main').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForLoadState('networkidle');
  // Data that arrives after network idle (a query refetching on focus) must
  // not swap content mid-scan; wait for in-flight loading indicators too.
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

test.describe('tier 16: WCAG 2.2 AA scan of every signed-in route', () => {
  test.beforeAll(async ({ baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    session = await bootstrapAdminViaApi(baseURL, {
      orgName: 'Axe Org',
      adminName: 'Axe Admin',
      adminEmail: 'axe@promptsheon.test',
    });
  });

  // Both themes ship: with no stored choice the page follows the system
  // colour scheme, so each route is scanned in light and in dark.
  for (const colorScheme of COLOR_SCHEMES) for (const path of TIER_ONE_ROUTES) {
    test(`${path} in ${colorScheme} has no WCAG 2.2 A or AA violations`, async ({ page }) => {
      if (!session) throw new Error('session not bootstrapped');
      // Transitions caught half way report contrast against a colour the
      // page never settles on; the product honours reduced motion.
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme });
      await seedSession(page, session);
      await page.goto(path);
      await settle(page);
      // Guards the scan itself: a theme that silently stayed light would pass for dark.
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark');

      await expectNoWcagViolations(page, `${path} (${colorScheme})`);
    });
  }
});
