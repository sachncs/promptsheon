import { test, expect, request } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { connectReplayedClaude, REPLAYED_CLAUDE_MODEL } from './helpers/claude';

// Short and fixed, so the playground request matches its recorded exchange.
const PLAYGROUND_PROMPT = 'Reply with the single word: ready';
// Fixed, so the preview's model calls match their recorded exchanges.
const PREVIEW_INPUT = 'My parcel arrived damaged and I need a replacement before Friday.';

test.describe('tier 11: browser execution journey', () => {
  test('saves a capability, runs a Claude preview, and shows its trace', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const admin: SessionInfo = await bootstrapAdminViaApi(baseURL, {
      orgName: `Tier 11 Org ${Date.now()}`,
      adminName: 'Tier 11 Admin',
      adminEmail: `tier-11-${Date.now()}@promptsheon.test`,
    });
    const api = await request.newContext({ baseURL });
    const headers = { Authorization: `Bearer ${admin.apiKey}` };

    await connectReplayedClaude(api, baseURL, admin.apiKey);

    const workspaceResponse = await api.post('/api/workspaces', {
      headers,
      data: { name: `Tier 11 workspace ${Date.now()}`, organization: admin.orgName },
    });
    expect(workspaceResponse.ok(), await workspaceResponse.text()).toBeTruthy();
    const workspace = (await workspaceResponse.json()) as { id: string };

    const projectResponse = await api.post('/api/projects', {
      headers,
      data: { workspaceId: workspace.id, name: `Tier 11 project ${Date.now()}`, description: '' },
    });
    expect(projectResponse.ok(), await projectResponse.text()).toBeTruthy();
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);

    await page.goto('/app/editor');
    await page.getByRole('button', { name: /customer support triage/i }).click();
    await page.getByLabel('Or create capability').fill('Tier 11 support triage');
    await page.getByRole('button', { name: /^save/i }).click();
    await page.waitForURL(/\/app\/editor\/[0-9a-f]{64}$/, { timeout: 15_000 });

    // The preview runs the agent on the person's own input, then opens the trace of that run.
    await page.getByRole('textbox', { name: 'Preview input' }).fill(PREVIEW_INPUT);
    await page.getByRole('button', { name: /run preview/i }).click();
    await page.waitForURL(/\/app\/traces\/[^/]+$/, { timeout: 30_000 });
    await expect(page.getByText('success', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { level: 1, name: /Tier 11 support triage/ })).toBeVisible();
  });

  test('runs Claude in the playground and reuses its cache', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');

    const admin: SessionInfo = await bootstrapAdminViaApi(baseURL, {
      orgName: `Playground Org ${Date.now()}`,
      adminName: 'Playground Admin',
      adminEmail: `playground-${Date.now()}@promptsheon.test`,
    });
    const api = await request.newContext({ baseURL });
    await connectReplayedClaude(api, baseURL, admin.apiKey);
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/playground');
    await page.locator('textarea').first().fill(PLAYGROUND_PROMPT);
    await page.getByLabel('Model').fill(REPLAYED_CLAUDE_MODEL);
    await page.getByRole('button', { name: /^run$/i }).click();
    await expect(page.getByText(`anthropic/${REPLAYED_CLAUDE_MODEL}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('pre').filter({ hasText: /ready/i })).toBeVisible();
    await expect(page.getByText('cache hit', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: /^run$/i }).click();
    await expect(page.getByText('cache hit', { exact: true })).toBeVisible({ timeout: 15_000 });
  });
});
