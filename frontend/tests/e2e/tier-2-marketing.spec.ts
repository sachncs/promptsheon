import { test, expect } from '@playwright/test';

test.describe('tier 2: marketing surface', () => {
  test('landing page renders the hero and CTAs', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: /start building/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /read the docs/i })).toHaveAttribute('href', '/docs');
    await expect(page.getByText(/adaptive agent engineering platform/i).first()).toBeVisible();
  });

  test('visitor navigation opens the developer docs route', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Docs', exact: true }).first()).toHaveAttribute('href', '/docs');
  });

  test('docs index renders the section tabs', async ({ page }) => {
    await page.goto('/docs');
    await expect(page.getByRole('link', { name: /quickstart/i }).first()).toBeVisible();
  });

  test('docs index renders the product model', async ({ page }) => {
    await page.goto('/docs');
    await expect(page.locator('main')).toBeVisible();
    await expect(page.getByText(/executable specification/i)).toBeVisible();
  });

  test('onboarding entry renders for a fresh or configured installation', async ({ page }) => {
    await page.goto('/onboarding');

    // A configured installation redirects onboarding to the control plane
    // once the stored session is restored, which can happen after the page
    // first renders. Wait for whichever destination settles rather than
    // reading the URL before the redirect has had a chance to run.
    const controlPlane = page.getByRole('heading', { name: /capability health/i });
    const onboardingStep = page.getByRole('button', { name: /begin setup/i })
      .or(page.getByRole('heading', { name: /choose a model provider|workspace ready/i }));
    await expect(controlPlane.or(onboardingStep).first()).toBeVisible();
    await expect(page).toHaveURL(/\/(onboarding|app)(\/|$)/);
  });
});
