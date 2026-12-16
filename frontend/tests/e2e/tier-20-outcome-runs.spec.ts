import { test, expect } from '@playwright/test';
import { clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';
import { organizationWithBuiltIntent } from './helpers/intents';

const TASK = 'Love the new dark mode, but the app crashes when I open settings.';
/** A task no exchange was recorded for: its run is refused by the replayed Claude. */
const UNRECORDED_TASK = 'Shipping took three weeks and nobody answered my emails.';

test.describe('tier 20: outcome runs', () => {
  test('runs tasks as server-side jobs: a recorded one completes, an unrecorded one fails and is shown again after a reload', async ({ page, baseURL }) => {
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
    const runTask = async (task: string) => {
      const json = form.getByLabel('Task inputs, as a JSON object');
      if (await json.count() > 0) {
        await json.fill(JSON.stringify({ review: task }));
      } else {
        const fields = await form.getByRole('textbox').all();
        expect(fields.length).toBeGreaterThan(0);
        for (const field of fields) await field.fill(task);
      }
      await expect(run).toBeEnabled();
      await run.click();
    };
    const outcome = page.getByRole('region', { name: 'Outcome' });

    // The agent's exchanges for this task are recorded, so the run completes and the page shows its output.
    await runTask(TASK);
    await expect(outcome.getByText(/^(Delivered|Incomplete)$/)).toBeVisible({ timeout: claudeTimeout(90_000) });
    await expect(outcome.getByRole('heading', { name: /^Output/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel task' })).toHaveCount(0);
    await expectNoWcagViolations(page, 'the intent page with a completed outcome');

    // Recording would capture the next task's exchange too, and it must stay unrecorded.
    if (process.env['PROMPTSHEON_CLAUDE_RECORD'] === '1') return;

    // No exchange was recorded for this task, so the replayed Claude refuses its run and the outcome ends failed, spending nothing.
    await runTask(UNRECORDED_TASK);
    await expect(outcome).toContainText('Failed', { timeout: claudeTimeout(60_000) });
    await expect(outcome).toContainText('the run did not complete');
    await expect(page.getByRole('button', { name: 'Cancel task' })).toHaveCount(0);
    await expect(run).toBeEnabled();
    await expectNoWcagViolations(page, 'the intent page with a failed outcome');

    // The task lives on the server: a fresh page load finds the last one, ended, with its result and the inputs it ran on.
    await page.reload();
    await expect(page.getByRole('region', { name: 'Outcome' })).toContainText('Failed');
    const inputs = page.getByRole('group').filter({ hasText: 'Inputs of this task' });
    await inputs.getByText('Inputs of this task').click();
    await expect(inputs).toContainText(UNRECORDED_TASK);
    await expect(page.getByRole('button', { name: 'Run task' })).toBeEnabled();
  });
});
