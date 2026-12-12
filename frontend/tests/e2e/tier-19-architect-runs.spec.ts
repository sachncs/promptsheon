import { test, expect, request, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout, connectReplayedClaude } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';

// The request and answers of tier 14, so every model call replays the exchanges it recorded.
const REQUEST = 'An agent that reads each new customer review of our app and tags it as praise, complaint or feature request, so the product team can see trends. It never replies to the reviewer.';
const ANSWER = 'Yes, assume that.';

interface IntentView {
  id: string;
  head: { seq: number; questions: Array<{ assumptionId: string }>; spec: { examples: Array<{ id: string; status: string }> } };
  gaps: unknown[];
}

/**
 * Takes the tier 14 request to a confirmed, planned and built intent through
 * the API, as that journey does through the page: answering every question,
 * accepting every example, then planning and building.
 */
async function builtIntent(api: APIRequestContext, headers: Record<string, string>, workspaceId: string, projectId: string): Promise<IntentView> {
  const send = async (path: string, data: object): Promise<IntentView> => {
    const response = await api.post(path, { headers, data, timeout: claudeTimeout(30_000) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
    return (await response.json()) as IntentView;
  };
  let intent = await send('/api/intents', { workspaceId, request: REQUEST });
  for (let round = 0; intent.head.questions.length > 0; round += 1) {
    expect(round, 'elicitation kept asking').toBeLessThan(8);
    intent = await send(`/api/intents/${intent.id}/answers`, {
      fromSeq: intent.head.seq,
      answers: intent.head.questions.map((question) => ({ assumptionId: question.assumptionId, answer: ANSWER })),
    });
  }
  for (const example of intent.head.spec.examples.filter((item) => item.status !== 'accepted')) {
    intent = await send(`/api/intents/${intent.id}/examples/${example.id}`, { fromSeq: intent.head.seq, decision: 'accept' });
  }
  expect(intent.gaps).toEqual([]);
  await send(`/api/intents/${intent.id}/confirm`, { seq: intent.head.seq });
  await send(`/api/intents/${intent.id}/plan`, { seq: intent.head.seq });
  await send(`/api/intents/${intent.id}/builds`, { seq: intent.head.seq, projectId, capabilityName: 'Review tagger' });
  return intent;
}

test.describe('tier 19: architect runs', () => {
  test('runs the architect as a server-side job whose progress and report the page shows again after a reload', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 4);
    if (!baseURL) throw new Error('baseURL not provided');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Tier 19 Org ${stamp}`, adminEmail: `tier-19-${stamp}@promptsheon.test` });
    const api = await request.newContext({ baseURL });
    const headers = { Authorization: `Bearer ${admin.apiKey}` };
    await connectReplayedClaude(api, baseURL, admin.apiKey);
    const workspace = await api.post('/api/workspaces', { headers, data: { name: `Tier 19 workspace ${stamp}`, organization: admin.orgName } });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();
    const workspaceId = ((await workspace.json()) as { id: string }).id;
    const project = await api.post('/api/projects', { headers, data: { workspaceId, name: 'Reviews', description: '' } });
    expect(project.ok(), await project.text()).toBeTruthy();
    const intent = await builtIntent(api, headers, workspaceId, ((await project.json()) as { id: string }).id);
    await api.dispose();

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
