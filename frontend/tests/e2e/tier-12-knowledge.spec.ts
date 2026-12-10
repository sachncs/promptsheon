import { test, expect } from '@playwright/test';
import { toast } from './helpers/toast';
import { walkOnboarding } from './helpers/walk-onboarding';

test.describe('tier 12: knowledge', () => {
  test('curates a document into drafts and publishes one to agents by verifying it', async ({ page }) => {
    test.setTimeout(60_000);
    await walkOnboarding(page);
    await page.goto('/app/knowledge');
    await expect(page.getByRole('heading', { name: 'Knowledge', level: 1 })).toBeVisible();

    // The document reaches the curator's prompt, so it is fixed to match its
    // recorded Claude exchange. Every term must name exactly one concept, which
    // holds because each suite run starts from a fresh database.
    const run = 'E2E';
    await page.getByLabel(/^title/i).first().fill(`Plans ${run}`);
    await page.getByLabel(/document text/i).fill(`# Refund window ${run}\nRefunds within 17 days of purchase.\n# Annual plans ${run}\nRefunded pro rata after day 17.`);
    await page.getByRole('button', { name: 'Propose concepts' }).click();
    await expect(toast(page, '2 draft concepts proposed')).toBeVisible();

    const detail = page.getByRole('article', { name: `Concept Refund window ${run}` });
    await expect(detail.getByText('draft', { exact: true })).toBeVisible();
    await detail.getByRole('button', { name: 'Verify and publish to agents' }).click();
    await expect(toast(page, 'Concept verified')).toBeVisible();
    await expect(detail.getByText('human-reviewed', { exact: true })).toBeVisible();
    await expect(detail.getByText('stable', { exact: true })).toBeVisible();
  });
});
