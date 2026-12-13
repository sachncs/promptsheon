import { expect, test, type Page } from '@playwright/test';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 30: every docs page a visitor reaches from the docs navigation renders
// its own heading, passes the WCAG 2.2 AA scan, and leads nowhere broken:
// each in-page anchor names an element on the page, and each /docs link
// answers with a page rather than a 404.

/** Each docs page and the heading it opens with. */
const DOCS_PAGES: ReadonlyArray<{ path: string; heading: string }> = [
  { path: '/docs/agents', heading: 'Build an agent specification' },
  { path: '/docs/api', heading: 'API reference' },
  { path: '/docs/cli', heading: 'CLI' },
  { path: '/docs/evals', heading: 'Evaluation engine' },
  { path: '/docs/releases', heading: 'Release workflow' },
  { path: '/docs/repos', heading: 'Repositories' },
  { path: '/docs/retention', heading: 'Retention & purge' },
  { path: '/docs/sdk', heading: 'SDK' },
  { path: '/docs/signing', heading: 'Operator signing keys' },
  { path: '/docs/vault', heading: 'Vault & secret manager' },
];

/** Every link target on the page, as the browser resolved it. */
async function linkTargets(page: Page): Promise<URL[]> {
  const hrefs = await page.locator('a[href]').evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
  return hrefs.map((href) => new URL(href));
}

/** Docs paths already proven to answer, so each is requested once per run. */
const resolvedDocsPaths = new Set<string>();

test.describe('tier 30: the docs pages', () => {
  for (const { path, heading } of DOCS_PAGES) {
    test(`${path} renders its content, and every docs link and anchor on it resolves`, async ({ page, baseURL }) => {
      if (!baseURL) throw new Error('baseURL not provided');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const response = await page.goto(path);
      expect(response?.status(), `${path} status`).toBe(200);
      await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
      // The page's own sections, not only the shared navigation.
      expect(await page.getByRole('main').getByRole('heading', { level: 2 }).count(), `${path} has sections`).toBeGreaterThan(0);

      const origin = new URL(baseURL).origin;
      const targets = (await linkTargets(page)).filter((target) => target.origin === origin);
      const docsTargets = targets.filter((target) => target.pathname === '/docs' || target.pathname.startsWith('/docs/'));
      expect(docsTargets.length, `${path} links into the docs`).toBeGreaterThan(0);

      for (const target of docsTargets) {
        if (resolvedDocsPaths.has(target.pathname)) continue;
        const answer = await page.request.get(target.pathname);
        expect(answer.status(), `${path} links to ${target.pathname}`).toBe(200);
        resolvedDocsPaths.add(target.pathname);
      }

      // Anchors: those on this page must name one of its elements; those on another docs page are checked there.
      const anchored = targets.filter((target) => target.hash.length > 1);
      for (const target of anchored) {
        const id = decodeURIComponent(target.hash.slice(1));
        if (target.pathname !== new URL(page.url()).pathname) {
          const other = await page.context().newPage();
          try {
            await other.goto(target.pathname);
            expect(await other.locator(`[id="${id}"]`).count(), `${path} links to ${target.pathname}#${id}`).toBe(1);
          } finally {
            await other.close();
          }
          continue;
        }
        expect(await page.locator(`[id="${id}"]`).count(), `${path} links to #${id}`).toBe(1);
      }

      await expectNoWcagViolations(page, path);
    });
  }

  test('the docs navigation leads from one page to the next', async ({ page }) => {
    await page.goto('/docs/agents');
    const navigation = page.getByRole('complementary');
    await navigation.getByRole('link', { name: 'Release workflow' }).click();
    await expect(page).toHaveURL(/\/docs\/releases$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Release workflow' })).toBeVisible();

    // Each page ends by pointing at the next one.
    await page.getByRole('main').getByRole('link', { name: 'Retention & purge' }).last().click();
    await expect(page).toHaveURL(/\/docs\/retention$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Retention & purge' })).toBeVisible();

    // A section link lands on that section of the page.
    await navigation.getByRole('link', { name: 'Graders' }).click();
    await expect(page).toHaveURL(/\/docs\/evals#graders$/);
    await expect(page.getByRole('heading', { level: 2, name: 'Graders' })).toBeInViewport();
  });
});
