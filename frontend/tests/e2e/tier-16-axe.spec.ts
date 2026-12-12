import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, seedSession, type SessionInfo } from './helpers/seed-session';
import { TIER_ONE_ROUTES } from './helpers/routes';

/** The axe rule tags for WCAG 2.0, 2.1 and 2.2 at levels A and AA. */
const WCAG_22_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

/** The colour schemes the product ships. */
const COLOR_SCHEMES = ['light', 'dark'] as const;

/**
 * Elements the scan leaves out. Each is a development tool that is not part
 * of the shipped page, never a product element.
 */
const EXCLUDED_SELECTORS = [
  // `next dev` injects its error overlay and route indicator inside this
  // shadow host. Production builds do not render it, and its markup belongs
  // to Next.js, so a finding there is not one this product can fix.
  'nextjs-portal',
];

let session: SessionInfo | null = null;

/** Formats axe violations so a failure names the rule, the impact and every offending node. */
function describeViolations(violations: Awaited<ReturnType<AxeBuilder['analyze']>>['violations']): string {
  return violations
    .map((violation) => {
      const nodes = violation.nodes.map((node) => `    ${node.target.join(' ')}\n      ${node.html.slice(0, 240)}\n      ${node.failureSummary ?? ''}`.trimEnd());
      return `${violation.id} (${violation.impact ?? 'unknown'}): ${violation.help}\n${nodes.join('\n')}`;
    })
    .join('\n');
}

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

      let builder = new AxeBuilder({ page }).withTags(WCAG_22_AA_TAGS);
      for (const selector of EXCLUDED_SELECTORS) builder = builder.exclude(selector);
      const { violations } = await builder.analyze();

      expect(violations.length, `WCAG violations on ${path} (${colorScheme}):\n${describeViolations(violations)}`).toBe(0);
    });
  }
});
