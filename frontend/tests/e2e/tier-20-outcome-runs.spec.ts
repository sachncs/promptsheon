import { test, expect } from '@playwright/test';
import { clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';
import { organizationWithBuiltIntent } from './helpers/intents';

const TASK = 'Love the new dark mode, but the app crashes when I open settings.';

test.describe('tier 20: outcome runs', () => {
  test('runs a task as a server-side job whose result the page shows again after a reload', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 4);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, intent } = await organizationWithBuiltIntent(baseURL, 20);

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto(`/app/intents/${intent.id}`);
    const run = page.getByRole('button', { name: 'Run task' });
    // The form appears once the confirmed version and its builds are read, and its fields are enabled once the last task is.
    await expect(run).toBeVisible();
    const form = page.locator('form').filter({ has: run });
    const json = form.getByLabel('Task inputs, as a JSON object');
    if (await json.count() > 0) {
      await json.fill(JSON.stringify({ review: TASK }));
    } else {
      const fields = await form.getByRole('textbox').all();
      expect(fields.length).toBeGreaterThan(0);
      for (const field of fields) await field.fill(TASK);
    }
    await expect(run).toBeEnabled();
    await run.click();

    // No exchange with the agent was recorded, so the replayed Claude refuses its run and the outcome ends failed, spending nothing.
    const outcome = page.getByRole('region', { name: 'Outcome' });
    await expect(outcome).toContainText('Failed', { timeout: claudeTimeout(60_000) });
    await expect(outcome).toContainText('the run did not complete');
    await expect(page.getByRole('button', { name: 'Cancel task' })).toHaveCount(0);
    await expect(run).toBeEnabled();
    await expectNoWcagViolations(page, 'the intent page with an outcome');

    // The task lives on the server: a fresh page load finds it, ended, with its result and the inputs it ran on.
    await page.reload();
    await expect(page.getByRole('region', { name: 'Outcome' })).toContainText('Failed');
    const inputs = page.getByRole('group').filter({ hasText: 'Inputs of this task' });
    await inputs.getByText('Inputs of this task').click();
    await expect(inputs).toContainText(TASK);
    await expect(page.getByRole('button', { name: 'Run task' })).toBeEnabled();
  });
});
