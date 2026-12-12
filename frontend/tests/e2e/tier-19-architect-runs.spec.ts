import { test, expect } from '@playwright/test';
import { clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';
import { organizationWithBuiltIntent } from './helpers/intents';

test.describe('tier 19: architect runs', () => {
  test('runs the architect as a server-side job whose progress and report the page shows again after a reload', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 4);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, intent } = await organizationWithBuiltIntent(baseURL, 19);

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto(`/app/intents/${intent.id}`);
    const start = page.getByRole('button', { name: /^Build and evaluate version \d+$/ });
    await expect(start).toBeEnabled();
    await start.click();

    // The build asks for access the person who made it cannot grant, so the run stops there and spends nothing on evaluation.
    const report = page.getByRole('region', { name: 'Architect report' });
    await expect(report).toContainText('Waiting for access decisions', { timeout: claudeTimeout(30_000) });
    const steps = report.getByRole('list', { name: 'Steps' }).getByRole('listitem');
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(0)).toContainText('Already done');
    await expect(steps.nth(2)).toContainText('Waiting');
    await expect(page.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);
    await expectNoWcagViolations(page, 'the intent page with an architect report');

    // The run lives on the server: a fresh page load finds it, ended, with its report.
    await page.reload();
    await expect(page.getByRole('region', { name: 'Architect report' })).toContainText('Waiting for access decisions');
    await expect(page.getByRole('button', { name: /^Build and evaluate version \d+$/ })).toBeEnabled();
  });
});
