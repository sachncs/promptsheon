import { createHmac } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { bootstrapAdminViaApi, seedSession } from './helpers/seed-session';

function sign(secret: string, body: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

test.describe('tier 13: incoming webhooks', () => {
  test('an admin creates an incoming webhook whose signed deliveries enqueue the agent', async ({ page, request, baseURL }) => {
    if (!baseURL) throw new Error('E2E base URL is required');
    const session = await bootstrapAdminViaApi(baseURL, {
      orgName: `Incoming Webhook Org ${Date.now()}`,
      adminEmail: `incoming-webhook-${Date.now()}@promptsheon.test`,
    });
    const workspaceName = `Webhook workspace ${Date.now()}`;
    const workspace = await request.post(`${baseURL}/api/workspaces`, {
      headers: { Authorization: `Bearer ${session.apiKey}` },
      data: { name: workspaceName, organization: session.orgName },
    });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();

    await seedSession(page, session);
    await page.goto('/app/agents/new');
    await page.getByRole('button', { name: 'Validate specification' }).click();
    await expect(page.getByText('Specification is valid and ready to create.')).toBeVisible();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByText('Revision created')).toBeVisible();

    await page.goto('/app/webhooks');
    await page.getByLabel('Label', { exact: true }).fill('Deploy events');
    await page.getByLabel('Event types (comma-separated)').fill('push');
    await page.getByLabel('Workspace', { exact: true }).selectOption({ label: workspaceName });
    const agent = page.getByLabel('Agent', { exact: true });
    await expect(agent.locator('option')).toHaveCount(2);
    await agent.selectOption({ index: 1 });
    await page.getByLabel(/Input mapping/).fill('ref=ref');
    await page.getByRole('button', { name: 'Add incoming webhook' }).click();

    const secret = (await page.getByTestId('incoming-webhook-secret').textContent()) ?? '';
    expect(secret).toMatch(/^whsec_/);
    const endpoint = (await page.getByText(/^\/api\/webhooks\/incoming\/[0-9a-f-]{36}$/).textContent()) ?? '';

    // The sender has no API key: the signature alone admits the delivery.
    const body = JSON.stringify({ ref: 'refs/heads/main' });
    const signature = sign(secret, body);
    const headers = { 'content-type': 'application/json', 'x-webhook-event': 'push', 'x-webhook-signature': signature };
    const delivered = await request.post(`${baseURL}${endpoint}`, { headers, data: body });
    expect(delivered.status(), await delivered.text()).toBe(202);
    const { executionJobId } = await delivered.json() as { executionJobId: string };
    const replayed = await request.post(`${baseURL}${endpoint}`, { headers, data: body });
    expect(replayed.status()).toBe(409);

    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Deliveries' }).click();
    await expect(page.getByText(`job ${executionJobId}`)).toBeVisible();
  });
});
