import { expect, test } from '@playwright/test';
import { bootstrapAdminViaApi, seedSession } from './helpers/seed-session';

test.describe('tier 15: autonomy', () => {
  test('an admin sets the level and caps, pulls the kill switch, and finds each change in the decisions', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('E2E base URL is required');
    const session = await bootstrapAdminViaApi(baseURL, {
      orgName: `Autonomy Org ${Date.now()}`,
      adminEmail: `autonomy-${Date.now()}@promptsheon.test`,
    });
    await seedSession(page, session);
    await page.goto('/app/autonomy');

    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    await expect(page.getByText('Used in the last 24 hours: 0 of 20.')).toBeVisible();
    await expect(page.getByText('No decisions yet')).toBeVisible();

    await page.getByRole('radio', { name: /^Propose/ }).check();
    await page.getByLabel(/Most autonomous actions a day/).fill('7');
    await page.getByLabel(/Most the platform may spend on its own a day/).fill('2.5');
    await page.getByRole('button', { name: 'Save level and caps' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    await expect(page.getByText('Used in the last 24 hours: 0 of 7.')).toBeVisible();

    // A cap outside the server's range is refused before it is sent.
    await page.getByLabel(/Most autonomous actions a day/).fill('5000');
    await expect(page.getByRole('alert').filter({ hasText: /Caps must be whole actions/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save level and caps' })).toBeDisabled();
    await page.getByLabel(/Most autonomous actions a day/).fill('7');

    // Whether scheduled work counts toward the caps is the organization's choice, kept across visits.
    const countScheduled = page.getByRole('checkbox', { name: 'Count scheduled work toward the caps' });
    await expect(countScheduled).toBeChecked();
    await countScheduled.uncheck();
    // So is whether canary rotations need Auto-promote; off until an admin turns it on.
    const rotation = page.getByRole('checkbox', { name: 'Canary rotations need Auto-promote' });
    await expect(rotation).not.toBeChecked();
    await rotation.check();
    await page.getByRole('button', { name: 'Save level and caps' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('checkbox', { name: 'Count scheduled work toward the caps' })).not.toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Canary rotations need Auto-promote' })).toBeChecked();
    await expect(page.getByText('Used in the last 24 hours: 0 of 7.')).toBeVisible();

    const halt = page.getByRole('button', { name: 'Halt autonomy' });
    await expect(halt).toBeDisabled();
    await page.getByLabel(/Why halt/).fill('Pausing for the quarterly audit');
    await halt.click();
    await expect(page.getByText('Halted', { exact: true })).toBeVisible();
    await expect(page.getByText(/Pausing for the quarterly audit/).first()).toBeVisible();

    await page.getByLabel(/Why resume/).fill('Audit finished');
    await page.getByRole('button', { name: 'Resume autonomy' }).click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();

    const rows = page.getByRole('table').getByRole('row');
    await expect(rows.filter({ hasText: 'autonomy.resumed' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'autonomy.halted' })).toContainText('Pausing for the quarterly audit');
    await expect(rows.filter({ hasText: 'autonomy.configured' })).toHaveCount(2);
    await expect(rows.filter({ hasText: 'autonomy.configured' }).first()).toContainText('Person');

    // Newest first: the change that stopped counting scheduled work.
    const configured = rows.filter({ hasText: 'autonomy.configured' }).first();
    await configured.getByText('Show evidence').click();
    await expect(configured.locator('pre')).toContainText('"level": "propose"');
    await expect(configured.locator('pre')).toContainText('"countScheduledWork": false');
    await expect(configured.locator('pre')).toContainText('"canaryRotationNeedsAutoPromote": true');
  });
});
