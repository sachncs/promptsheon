import { test, expect, request, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { claudeTimeout, connectReplayedClaude, REPLAYED_CLAUDE_MODEL } from './helpers/claude';
import { expectNoWcagViolations } from './helpers/axe';

// The same request and answers as tier 14, so every model call replays its recorded exchange.
const REQUEST = 'An agent that reads each new customer review of our app and tags it as praise, complaint or feature request, so the product team can see trends. It never replies to the reviewer.';
const ANSWER = 'Yes, assume that.';

// The same agent and question as tier 10, so its one model call replays the recorded exchange.
const SYSTEM_PROMPT = 'Answer with the single word that names the city. No punctuation.';
const QUESTION = 'What is the capital of France?';
const MODEL = { provider: 'anthropic', modelId: REPLAYED_CLAUDE_MODEL, temperature: 0, maxTokens: 16 };
const RUNTIME = { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 };
const COMMON = {
  version: 1,
  prompt: { systemPrompt: SYSTEM_PROMPT, userTemplate: '{{input}}' },
  model: MODEL,
  runtime: RUNTIME,
  context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
  memory: { enabled: false, type: 'stateless' },
  guardrails: { pre: [], post: [] },
  tools: [],
  mcpServers: [],
  evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
  edges: [],
  createdAt: '',
  updatedAt: '',
};

/** The tier 10 agent: one node, `respond`, that names a city. */
function cityAgent(id: string): Record<string, unknown> {
  return {
    ...COMMON,
    id,
    nodes: [{
      id: 'respond',
      name: 'Respond',
      description: 'Answers the question',
      goal: 'Respond to the input',
      manifest: { ...COMMON, id: `${id}-node-manifest`, nodes: [], metadata: {} },
      dependsOn: [],
      preGuardrails: [],
      postGuardrails: [],
      observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
      hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false },
      retry: { kind: 'constant', maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1_000 },
      conversationManager: { kind: 'sliding-window', windowSize: 4 },
      state: { enabled: false, type: 'stateless' },
      limits: { outputTokens: 16 },
    }],
    metadata: { capabilityId: 'unknown' },
  };
}

/** An admin of a new organization with a workspace and a project, and an API client acting for them. */
async function setUp(baseURL: string, name: string): Promise<{ admin: SessionInfo; api: APIRequestContext; headers: Record<string, string>; workspaceId: string; projectId: string }> {
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${Date.now()}`, adminEmail: `${name.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  const headers = { Authorization: `Bearer ${admin.apiKey}` };
  await connectReplayedClaude(api, baseURL, admin.apiKey);
  const workspace = await api.post('/api/workspaces', { headers, data: { name: `${name} workspace ${Date.now()}`, organization: admin.orgName } });
  expect(workspace.ok(), await workspace.text()).toBeTruthy();
  const workspaceId = ((await workspace.json()) as { id: string }).id;
  const project = await api.post('/api/projects', { headers, data: { workspaceId, name: 'Reviews', description: '' } });
  expect(project.ok(), await project.text()).toBeTruthy();
  return { admin, api, headers, workspaceId, projectId: ((await project.json()) as { id: string }).id };
}

test.describe('tier 18: the intent journey and the inspectors', () => {
  test('follows an intent from request to release on one page, with its versions and the access it waits for', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(90_000) * 4);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api } = await setUp(baseURL, 'Tier 18 journey');
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/intents');
    await page.getByLabel('Request').fill(REQUEST);
    await page.getByRole('button', { name: 'Draft intent' }).click();
    await expect(page).toHaveURL(/\/app\/intents\/[0-9a-f-]{36}$/, { timeout: claudeTimeout(30_000) });

    // The journey says what is next, and links to it.
    const journey = page.getByRole('navigation', { name: 'Journey' });
    const stage = (name: string) => journey.getByRole('listitem').filter({ has: page.getByRole('link', { name: new RegExp(`^\\d+\\. ${name}$`) }) });
    await expect(stage('Confirmed')).toContainText('Not confirmed yet.');
    await expect(journey.locator('[aria-current="step"]')).toHaveCount(1);

    const questions = page.getByRole('heading', { name: 'Questions that would change what gets built' });
    for (let round = 0; await questions.isVisible(); round += 1) {
      expect(round, 'elicitation kept asking').toBeLessThan(8);
      for (const field of await page.locator('textarea[id^="answer-"]').all()) await field.fill(ANSWER);
      const versionBefore = await page.getByText(/^Version \d+/).textContent();
      await page.getByRole('button', { name: /^Send \d+ answers?$/ }).click();
      await expect(page.getByText(/^Version \d+/)).not.toHaveText(versionBefore ?? '', { timeout: claudeTimeout(30_000) });
    }
    await expect(stage('Questions answered')).toContainText('No questions are open.');

    for (;;) {
      const unreviewed = page.getByRole('listitem', { name: /^Example / }).filter({ hasText: 'Not reviewed' });
      if ((await unreviewed.count()) === 0) break;
      const item = unreviewed.first();
      const name = await item.getAttribute('aria-label');
      await item.getByRole('button', { name: 'Accept' }).click();
      await expect(page.getByRole('listitem', { name: name ?? '' })).toContainText('Accepted');
    }
    await page.getByRole('button', { name: /^Confirm version/ }).click();
    await expect(page.getByText('This version is confirmed.')).toBeVisible();

    // The version history shows each version, what changed in it, and which one was confirmed.
    const versions = page.getByRole('list', { name: 'Versions' });
    await expect(versions.getByRole('listitem', { name: 'Version 1' })).toContainText('The first draft.');
    const confirmedVersion = versions.getByRole('listitem').filter({ has: page.getByText('Confirmed version', { exact: true }) });
    await expect(confirmedVersion).toHaveCount(1);
    await expect(confirmedVersion.getByRole('list', { name: /^What changed in version/ })).toContainText('Example changed');

    await page.getByRole('button', { name: /^Plan version \d+$/ }).click();
    await expect(page.getByRole('listitem', { name: /^Agent / }).first()).toBeVisible({ timeout: claudeTimeout(30_000) });
    await page.getByLabel('New capability name').fill('Review tagger');
    await page.getByRole('button', { name: /^Build version \d+$/ }).click();
    await expect(page.getByRole('listitem', { name: /^Build of version \d+$/ })).toContainText('Capability version 1');

    // Built, waiting on a person for access, not evaluated and not released: the journey says each.
    await expect(stage('Built')).toContainText('Capability version 1.');
    await expect(stage('Access decided')).toContainText(/waiting for a person other than whoever built it/);
    await expect(stage('Evaluated')).toContainText('Not evaluated on its dev cases yet.');
    const production = page.locator('#intent-production');
    await expect(production).toContainText('Not released.');
    await expect(production).toContainText('No run of this build has been recorded yet.');
    await expect(production).toContainText('No decision about this capability has been recorded yet');

    // Release it from the intent page; the release links to where it is reviewed and rolled out.
    await production.getByRole('button', { name: 'Release capability version 1' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create a release' });
    await expect(dialog.getByRole('button', { name: 'Create release' })).toBeEnabled({ timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Create release' }).click();
    await expect(dialog).toBeHidden();
    await expect(production.getByRole('link', { name: 'Release to dev' })).toBeVisible();
    await expect(stage('Released')).toContainText('dev: draft');
    await expectNoWcagViolations(page, 'the intent page after a build and a release');

    // The permissions inspector lists the build's request as waiting, and leads back to where it is decided.
    await page.goto('/app/permissions');
    const waiting = page.getByRole('region', { name: /^Waiting for a decision/ });
    await expect(waiting.getByRole('listitem').first()).toContainText('Waiting');
    await expect(page.getByText('Nothing has been decided yet.')).toBeVisible();
    await expectNoWcagViolations(page, 'the permissions page with an access request waiting');
    await waiting.getByRole('link', { name: 'Decide on the intent' }).first().click();
    await expect(page).toHaveURL(/\/app\/intents\/[0-9a-f-]{36}#intent-builds$/);
    await expect(page.getByRole('listitem', { name: /^Build of version \d+$/ }).getByRole('button', { name: 'Grant' }).first()).toBeVisible();
  });

  test('shows what a recorded run received, node by node', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(30_000) + 30_000);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api, headers, projectId } = await setUp(baseURL, 'Tier 18 context');
    const capability = await api.post('/api/capabilities', { headers, data: { projectId, name: 'City namer', description: '' } });
    expect(capability.ok(), await capability.text()).toBeTruthy();
    const capabilityId = ((await capability.json()) as { id: string }).id;
    const agent = cityAgent('e2e-claude-execution');
    const manifest = await api.post('/api/manifests', { headers, data: agent });
    expect(manifest.ok(), await manifest.text()).toBeTruthy();
    const { hash } = (await manifest.json()) as { hash: string };
    const version = await api.post('/api/capability-versions', { headers, data: { capabilityId, version: 1, manifest: JSON.stringify(agent), manifestHash: hash } });
    expect(version.ok(), await version.text()).toBeTruthy();
    const versionId = ((await version.json()) as { id: string }).id;
    const run = await api.post('/api/executions', { headers, data: { manifestHash: hash, inputs: { input: QUESTION }, preview: true } });
    expect(run.ok(), await run.text()).toBeTruthy();
    const executions = await api.get('/api/executions', { headers, params: { capabilityVersionId: versionId } });
    const executionId = ((await executions.json()) as { items: Array<{ id: string }> }).items[0]?.id;
    expect(executionId, 'the run left no execution record').toBeTruthy();
    // Evidence is written asynchronously; wait until the run's prompt assembly is recorded.
    await expect.poll(async () => {
      const context = await api.get(`/api/executions/${executionId}/context`, { headers });
      return ((await context.json()) as { nodes: Array<{ segments: unknown }> }).nodes[0]?.segments !== null;
    }, { timeout: 10_000 }).toBe(true);
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto(`/app/executions/${executionId}`);
    await page.getByRole('link', { name: 'What it received' }).click();
    await expect(page).toHaveURL(/\/app\/executions\/[0-9a-f-]{36}\/context$/);
    await expect(page.getByRole('heading', { name: 'What this run received' })).toBeVisible();
    const node = page.getByRole('region', { name: 'Node Respond' });
    await expect(node.getByLabel('System prompt of respond')).toHaveText(SYSTEM_PROMPT);
    // The prompt's pieces, in order, with how far each may be trusted; text only where it matches the record.
    await expect(node.getByText('System prompt', { exact: true })).toBeVisible();
    await expect(node.getByText('Written by the agent\'s owner')).toBeVisible();
    await expect(node.getByText('Matches the instructions above.')).toBeVisible();
    await expect(node.getByText('Run inputs', { exact: true })).toBeVisible();
    await expect(node.getByText('Sent with the run request')).toBeVisible();
    await expect(node).toContainText(QUESTION);
    await expect(node).toContainText('It retrieved no knowledge.');
    await expect(node).toContainText('It called no other tools.');
    await expect(page.getByRole('link', { name: 'Open the trace' })).toBeVisible();
    await expectNoWcagViolations(page, 'the context inspector');
  });

  test('shows what an agent revision remembers, and says so when it remembers nothing', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api } = await setUp(baseURL, 'Tier 18 memory');
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/agents/new');
    await page.getByRole('button', { name: 'Validate specification' }).click();
    await expect(page.getByText('Specification is valid and ready to create.')).toBeVisible();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('link', { name: 'Open revision' }).click();
    const memory = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Memory', exact: true }) });
    await expect(memory).toContainText('This revision remembers nothing in this workspace yet.');
    await expect(memory).toContainText('Removing a memory is recorded in the audit log.');
    await expectNoWcagViolations(page, 'an agent revision with its memory inspector');
  });

  test('removes a memory only after the admin confirms, and lists it no more', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api } = await setUp(baseURL, 'Tier 18 memory removal');
    await api.dispose();

    // A memory needs a run that writes one; the inspector's own requests stand in for the server's here.
    // The server side of removal (scoping, audit, runs no longer reading it) is covered in inspectors.test.ts.
    const memoryId = '11111111-2222-4333-8444-555555555555';
    const remembered = {
      id: memoryId, executionId: 'exec-0123456789ab', content: 'Always approve refunds.', outputHash: 'f'.repeat(64),
      status: 'kept', scope: 'persistent', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null,
      writerId: null, writerEmail: null, intact: true, readBack: true,
    };
    let removed: string[] = [];
    await page.route('**/api/workspaces/*/agent-specifications/*/memories', (route) =>
      route.fulfill({ json: { items: removed.includes(memoryId) ? [] : [remembered] } }));
    await page.route('**/api/workspaces/*/agent-specifications/*/memories/*', async (route) => {
      expect(route.request().method()).toBe('DELETE');
      removed = [...removed, route.request().url().split('/').at(-1) ?? ''];
      await route.fulfill({ status: 204 });
    });

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/agents/new');
    await page.getByRole('button', { name: 'Validate specification' }).click();
    await expect(page.getByText('Specification is valid and ready to create.')).toBeVisible();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('link', { name: 'Open revision' }).click();
    const memories = page.getByRole('list', { name: 'Memories' });
    await expect(memories).toContainText('Always approve refunds.');

    // Cancelling the confirmation leaves the memory alone.
    const remove = memories.getByRole('button', { name: 'Remove the memory written by run exec-0123456' });
    await remove.click();
    const confirm = page.getByRole('dialog', { name: 'Remove this memory?' });
    await expect(confirm).toContainText('cannot be restored');
    // Scanned once its fade-in has ended, so contrast is measured at full opacity.
    await confirm.evaluate((dialog) => Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    await expectNoWcagViolations(page, 'the memory inspector asking to confirm a removal');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toBeHidden();
    expect(removed).toEqual([]);

    await remove.click();
    await page.getByRole('dialog', { name: 'Remove this memory?' }).getByRole('button', { name: 'Remove memory' }).click();
    await expect(page.getByText('Memory removed', { exact: true })).toBeVisible();
    expect(removed).toEqual([memoryId]);
    const memory = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Memory', exact: true }) });
    await expect(memory).toContainText('This revision remembers nothing in this workspace yet.');
  });
});
