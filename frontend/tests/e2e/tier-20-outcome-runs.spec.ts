import { test, expect } from '@playwright/test';
import { clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';
import { organizationWithBuiltIntent } from './helpers/intents';

const TASK = 'Love the new dark mode, but the app crashes when I open settings.';
/** A task no exchange was recorded for: its run is refused by the replayed Claude. */
const UNRECORDED_TASK = 'Shipping took three weeks and nobody answered my emails.';

test.describe('tier 20: outcome runs', () => {
  test('runs tasks as server-side jobs: a recorded one completes, an unrecorded one fails plainly and is shown again after a reload', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 4);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, intent } = await organizationWithBuiltIntent(baseURL, 20);

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto(`/app/intents/${intent.id}`);

    // The version history labels each example review by the start of its input, with the whole example behind a disclosure.
    const confirmed = page.getByRole('list', { name: 'Versions' }).getByRole('listitem', { name: `Version ${intent.head.seq}` });
    const accepted = confirmed.getByRole('list', { name: `What changed in version ${intent.head.seq}` }).getByRole('group').filter({ hasText: 'Example accepted: ' });
    await expect(accepted).toHaveCount(1);
    // At most 60 characters of the input are quoted, so a long JSON example is not repeated in full.
    expect(((await accepted.locator('summary').textContent()) ?? '').length).toBeLessThanOrEqual('Example accepted: '.length + 61);
    await expect(accepted.locator('pre')).toBeHidden();
    await accepted.locator('summary').click();
    await expect(accepted.locator('pre')).toContainText('Review: accepted');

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
    // The provider's refusal reads as one sentence; its raw message waits behind a disclosure, without the server's file paths.
    await expect(outcome).toContainText('The run did not complete: step');
    await expect(outcome).toContainText('got no answer from the model, because Anthropic refused the request (HTTP 501).');
    const details = outcome.getByRole('group').filter({ hasText: 'Error details' });
    await expect(details.locator('pre')).toBeHidden();
    await details.getByText('Error details').click();
    await expect(details.locator('pre')).toContainText('Anthropic responded 501');
    await expect(details.locator('pre')).toContainText('[server path]');
    await expect(details.locator('pre')).not.toContainText('/claude-cassettes');
    // The run ended before anything could be verified, so no check is reported as judged unmet.
    await expect(outcome.getByRole('heading', { name: 'Checks not run' })).toBeVisible();
    await expect(outcome.getByText('Not checked', { exact: true }).first()).toBeVisible();
    await expect(outcome.getByText('Not met', { exact: true })).toHaveCount(0);
    await expect(outcome).toContainText('Attempt 1: run failed, not checked');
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
