import { test, expect } from '@playwright/test';
import { walkOnboarding } from './helpers/walk-onboarding';

test.describe('tier 12: knowledge', () => {
  test('curates a document into drafts and publishes one to agents by verifying it', async ({ page }) => {
    test.setTimeout(60_000);
    await walkOnboarding(page);
    await page.goto('/app/knowledge');
    await expect(page.getByRole('heading', { name: 'Knowledge', level: 1 })).toBeVisible();

    const title = `Plans ${Date.now()}`;
    await page.getByLabel(/^title/i).first().fill(title);
    await page.getByLabel(/document text/i).fill('# Refund window\nRefunds within 17 days of purchase.\n# Annual plans\nRefunded pro rata after day 17.');
    await page.getByRole('button', { name: 'Propose concepts' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: '2 draft concepts proposed' })).toBeVisible();

    const detail = page.getByRole('article', { name: 'Concept Refund window' });
    await expect(detail.getByText('draft', { exact: true })).toBeVisible();
    await detail.getByRole('button', { name: 'Verify and publish to agents' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: 'Concept verified' })).toBeVisible();
    await expect(detail.getByText('human-reviewed', { exact: true })).toBeVisible();
    await expect(detail.getByText('stable', { exact: true })).toBeVisible();
  });
});
