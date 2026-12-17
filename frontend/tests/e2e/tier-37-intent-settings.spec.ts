import { test, expect, request } from '@playwright/test';
import { clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';
import { GO_LIVE_CUTOFF, organizationWithBuiltIntent } from './helpers/intents';

// Tier 37: an intent's settings are asked for when it is built and fixed for
// the version built (feature brief 1, UX finding N6). The Review tagger
// declares a go-live cutoff; built without one, every task is refused before
// the agent runs, naming the setting; building a new version with it clears
// the refusal. Only the intent's recorded drafting and planning call Claude:
// no task runs, so nothing here needs a new recording.

const TASK = 'Love the new dark mode, but the app crashes when I open settings.';

test.describe('tier 37: intent settings', () => {
  test('asks for the go-live cutoff when building, shows it, and refuses a task of a build without it before the agent runs', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 2);
    if (!baseURL) throw new Error('baseURL not provided');
    // Built without a value for the cutoff its plan declares.
    const { admin, intent } = await organizationWithBuiltIntent(baseURL, 37, {});

    // The API refuses a task of that build before queueing it, naming the setting.
    const api = await request.newContext({ baseURL });
    try {
      const refused = await api.post(`/api/intents/${intent.id}/outcomes`, { headers: { Authorization: `Bearer ${admin.apiKey}` }, data: { inputs: { review: TASK } } });
      expect(refused.status()).toBe(409);
      const body = (await refused.json()) as { error: { code: string; message: string; settings: unknown } };
      expect(body.error.code).toBe('SETTINGS_MISSING');
      expect(body.error.message).toContain('"Go-live cutoff"');
      expect(body.error.settings).toEqual([{ key: 'go-live-cutoff', name: 'Go-live cutoff' }]);
    } finally {
      await api.dispose();
    }

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto(`/app/intents/${intent.id}`);

    // The plan names the setting, and the build shows it has no value.
    await expect(page.getByRole('heading', { name: 'Settings it needs on every run' })).toBeVisible();
    const builds = page.getByRole('listitem', { name: /^Build of version \d+$/ });
    await expect(builds).toHaveCount(1);
    const unset = builds.first().getByRole('definition');
    await expect(unset).toHaveText('Not set');

    // The task form says why its tasks are refused; running one anyway is refused by the server with the same reason.
    const run = page.getByRole('button', { name: 'Run task' });
    await expect(run).toBeVisible();
    const form = page.locator('form').filter({ has: run });
    await expect(form.getByRole('status')).toContainText('This build has no value for "Go-live cutoff"');
    for (const field of await form.getByRole('textbox').all()) await field.fill(TASK);
    await expect(run).toBeEnabled();
    await run.click();
    await expect(page.getByRole('alert').filter({ hasText: '"Go-live cutoff"' })).toContainText('build a new version that sets it');
    await expect(page.getByRole('region', { name: 'Outcome' })).toHaveCount(0);
    await expectNoWcagViolations(page, 'the intent page with a build missing a setting');

    // Build a new version with the cutoff: the build form asks for it, and warns while it is blank.
    const buildForm = page.locator('form').filter({ has: page.getByRole('button', { name: /^Build version \d+$/ }) });
    await expect(buildForm.getByRole('group', { name: 'Settings for this version' })).toBeVisible();
    await expect(buildForm.getByRole('status')).toContainText('Without "Go-live cutoff", every run of this version will be refused');
    await buildForm.getByLabel('Go-live cutoff').fill(` ${GO_LIVE_CUTOFF} `);
    await expect(buildForm.getByRole('status')).toHaveCount(0);
    await buildForm.getByLabel('New capability name').fill('Review tagger with cutoff');
    await buildForm.getByRole('button', { name: /^Build version \d+$/ }).click();

    // The newest build carries the value, trimmed, and its tasks are no longer refused for it.
    await expect(builds).toHaveCount(2);
    await expect(builds.first().getByRole('definition')).toHaveText(GO_LIVE_CUTOFF);
    await expect(builds.nth(1).getByRole('definition')).toHaveText('Not set');
    await expect(form.getByRole('status')).toHaveCount(0);
    await expectNoWcagViolations(page, 'the intent page after building with its settings');
  });
});
