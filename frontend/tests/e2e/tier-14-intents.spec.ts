import { test, expect, request } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout, connectReplayedClaude } from './helpers/claude';

// Fixed, so every elicitation round matches its recorded exchange.
const REQUEST = 'An agent that reads each new customer review of our app and tags it as praise, complaint or feature request, so the product team can see trends. It never replies to the reviewer.';
const ANSWER = 'Yes, assume that.';

test.describe('tier 14: intents', () => {
  test('drafts an intent from a request, answers its questions, reviews its examples, confirms it, plans its agents and builds them', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 4);
    if (!baseURL) throw new Error('baseURL not provided');
    const admin = await bootstrapAdminViaApi(baseURL, {
      orgName: `Tier 14 Org ${Date.now()}`,
      adminEmail: `tier-14-${Date.now()}@promptsheon.test`,
    });
    const api = await request.newContext({ baseURL });
    await connectReplayedClaude(api, baseURL, admin.apiKey);
    const workspace = await api.post('/api/workspaces', {
      headers: { Authorization: `Bearer ${admin.apiKey}` },
      data: { name: `Tier 14 workspace ${Date.now()}`, organization: admin.orgName },
    });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();
    const project = await api.post('/api/projects', {
      headers: { Authorization: `Bearer ${admin.apiKey}` },
      data: { workspaceId: ((await workspace.json()) as { id: string }).id, name: 'Reviews', description: '' },
    });
    expect(project.ok(), await project.text()).toBeTruthy();
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app');
    // A click that lands before hydration does nothing, so retry until the group is open.
    const build = page.getByRole('button', { name: 'Build' });
    await expect(async () => {
      if ((await build.getAttribute('aria-expanded')) !== 'true') await build.click();
      await expect(build).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 });
    }).toPass();
    await page.getByRole('link', { name: 'Intents' }).click();
    await expect(page).toHaveURL(/\/app\/intents$/);

    await page.getByLabel('Request').fill(REQUEST);
    await page.getByRole('button', { name: 'Draft intent' }).click();
    await expect(page).toHaveURL(/\/app\/intents\/[0-9a-f-]{36}$/, { timeout: claudeTimeout(30_000) });
    await expect(page.getByRole('heading', { name: 'What we understood' })).toBeVisible();
    const confirmButton = page.getByRole('button', { name: /^Confirm version/ });
    await expect(confirmButton).toBeDisabled();

    // Answer every question until none are left; each round leaves fewer.
    const questions = page.getByRole('heading', { name: 'Questions that would change what gets built' });
    for (let round = 0; await questions.isVisible(); round += 1) {
      expect(round, 'elicitation kept asking').toBeLessThan(8);
      const fields = page.locator('textarea[id^="answer-"]');
      for (const field of await fields.all()) await field.fill(ANSWER);
      const versionBefore = await page.getByText(/^Version \d+/).textContent();
      await page.getByRole('button', { name: /^Send \d+ answers?$/ }).click();
      await expect(page.getByText(/^Version \d+/)).not.toHaveText(versionBefore ?? '', { timeout: claudeTimeout(30_000) });
    }

    // Confirm by example: accept each one, which needs no model call.
    for (;;) {
      const unreviewed = page.getByRole('listitem', { name: /^Example / }).filter({ hasText: 'Not reviewed' });
      if ((await unreviewed.count()) === 0) break;
      const item = unreviewed.first();
      const name = await item.getAttribute('aria-label');
      await item.getByRole('button', { name: 'Accept' }).click();
      await expect(page.getByRole('listitem', { name: name ?? '' })).toContainText('Accepted');
    }

    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(page.getByText('This version is confirmed.')).toBeVisible();
    await expect(page.getByText('Confirmed', { exact: true })).toBeVisible();

    // Plan the confirmed version: at least one agent, with cases held back for testing.
    await page.getByRole('button', { name: /^Plan version \d+$/ }).click();
    await expect(page.getByRole('listitem', { name: /^Agent / }).first()).toBeVisible({ timeout: claudeTimeout(30_000) });
    await expect(page.getByText(/held back to test the result/)).toBeVisible();
    await expect(page.getByRole('button', { name: /^Plan version/ })).toHaveCount(0);

    // Build the plan: the build names the intent version it came from.
    await expect(page.getByText('Nothing has been built from this intent yet.')).toBeVisible();
    await page.getByLabel('New capability name').fill('Review tagger');
    await page.getByRole('button', { name: /^Build version \d+$/ }).click();
    const built = page.getByRole('listitem', { name: /^Build of version \d+$/ });
    await expect(built).toContainText('Capability version 1');
    // The person who made a build cannot grant the access it asks for.
    await built.getByRole('button', { name: 'Grant' }).first().click();
    await expect(page.getByRole('alert').filter({ hasText: 'maker-checker' })).toBeVisible();

    await page.getByRole('link', { name: 'All intents' }).click();
    // Wait for the list itself: the request also sits, collapsed, on the page just left.
    // The dev server can take several seconds to render the list on a busy CI runner.
    await expect(page).toHaveURL(/\/app\/intents$/, { timeout: 15_000 });
    await expect(page.getByText(REQUEST)).toBeVisible();
  });
});
