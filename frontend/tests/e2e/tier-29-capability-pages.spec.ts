import { expect, test, type APIRequestContext } from '@playwright/test';
import { clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout, REPLAYED_CLAUDE_MODEL } from './helpers/claude';
import { seedProject } from './helpers/seed-project';
import { CITY_QUESTION, seedCityCapability, type SeededCityCapability } from './helpers/city-agent';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 29: the pages of one capability, on data created through the API: its
// overview with its versions, graph and releases; the runs of its versions;
// its releases; and the trace one of those runs left, with its spans, its
// evidence and the scores a person asks for.

const CAPABILITY_NAME = 'City namer';

async function getJson<T>(api: APIRequestContext, headers: Record<string, string>, path: string, params?: Record<string, string | number>): Promise<T> {
  const response = await api.get(path, { headers, ...(params ? { params } : {}) });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/** A dev release of the capability's version 1, created through the API as the release dialog does. */
async function seedRelease(api: APIRequestContext, headers: Record<string, string>, seeded: SeededCityCapability): Promise<string> {
  const response = await api.post('/api/releases', {
    headers,
    data: { capabilityId: seeded.capabilityId, capabilityVersion: 1, capabilityVersionId: seeded.versionId, environment: 'dev', manifest: seeded.manifest },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return ((await response.json()) as { id: string }).id;
}

/** The trace the run left, found by the manifest name the executor gives it. */
async function traceOf(api: APIRequestContext, headers: Record<string, string>, manifestHash: string): Promise<string> {
  const traces = await getJson<{ items: Array<{ id: string }> }>(api, headers, '/api/traces', { page: 1, pageSize: 25, nameLike: `manifest:${manifestHash.slice(0, 12)}` });
  const id = traces.items[0]?.id;
  if (!id) throw new Error('the run left no trace');
  return id;
}

test.describe('tier 29: a capability, its runs, its releases and a run\'s trace', () => {
  test('each page shows the capability\'s own versions, runs, releases and trace', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(30_000) + 60_000);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api, headers, projectId } = await seedProject(baseURL, 'Tier 29 capability');
    const seeded = await seedCityCapability(api, headers, projectId, CAPABILITY_NAME);
    const releaseId = await seedRelease(api, headers, seeded);
    const traceId = await traceOf(api, headers, seeded.manifestHash);
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.emulateMedia({ reducedMotion: 'reduce' });

    // The overview names the capability and counts its one version and one release.
    await page.goto(`/app/capabilities/${seeded.capabilityId}`);
    await expect(page.getByRole('heading', { level: 1, name: CAPABILITY_NAME })).toBeVisible();
    const identity = page.locator('dl');
    await expect(identity.locator('div').filter({ hasText: /^Versions/ })).toContainText('1');
    await expect(identity.locator('div').filter({ hasText: /^Open releases/ })).toContainText('1');
    await expect(page.getByText('v1', { exact: true })).toBeVisible();
    await expectNoWcagViolations(page, 'the capability overview');

    await page.getByRole('tab', { name: 'Versions' }).click();
    await expect(page.getByText('1 versions')).toBeVisible();
    const versionRow = page.getByRole('row').filter({ hasText: 'v1' });
    await expect(versionRow).toContainText(seeded.manifestHash.slice(0, 8));
    await expect(versionRow.getByRole('link', { name: 'Diff' })).toHaveAttribute('href', `/app/diff?capability=${seeded.capabilityId}&version=1`);

    // The graph is the version's own: its one node, not an illustration.
    await page.getByRole('tab', { name: 'Graph' }).click();
    await expect(page.locator('.react-flow__node')).toHaveCount(1);
    await expect(page.locator('.react-flow__node')).toHaveText('respond');

    await page.getByRole('tab', { name: 'Releases' }).click();
    const releaseRow = page.getByRole('row').filter({ hasText: 'dev' });
    await expect(releaseRow).toContainText('v1');
    await expectNoWcagViolations(page, 'the capability releases tab');

    // The capability's runs: the one its version 1 made.
    await page.goto(`/app/capabilities/${seeded.capabilityId}/executions`);
    await expect(page.getByRole('heading', { level: 1, name: 'Executions' })).toBeVisible();
    await expect(page.getByText('1 run(s)')).toBeVisible();
    const runRow = page.getByRole('row').filter({ hasText: seeded.executionId.slice(0, 12) });
    await expect(runRow).toContainText('v1');
    await expect(runRow).toContainText('completed');
    await expectNoWcagViolations(page, 'the capability executions page');
    await runRow.getByRole('link', { name: `${seeded.executionId.slice(0, 12)}…` }).click();
    await expect(page).toHaveURL(new RegExp(`/app/executions/${seeded.executionId}$`));

    // The capability's releases: the dev release, still a draft, opens its release page.
    await page.goto(`/app/capabilities/${seeded.capabilityId}/releases`);
    await expect(page.getByRole('heading', { level: 1, name: 'Releases' })).toBeVisible();
    await expect(page.getByText('1 configured')).toBeVisible();
    const devRelease = page.getByRole('row').filter({ hasText: 'dev' });
    await expect(devRelease).toContainText('draft');
    await expectNoWcagViolations(page, 'the capability releases page');
    await devRelease.click();
    await expect(page).toHaveURL(new RegExp(`/app/releases/${releaseId}$`));

    // The run's trace: named by the capability version it ran, with its status, spans and evidence; auto-evaluation adds the deterministic scores.
    await page.goto(`/app/traces/${traceId}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(`${CAPABILITY_NAME} v1`);
    await expect(page.getByText(`manifest:${seeded.manifestHash.slice(0, 12)}`)).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('success');
    await expect(page.getByText('1 root span(s).')).toBeVisible();
    const modelSpan = page.getByRole('listitem').filter({ hasText: 'llm:respond' });
    await expect(modelSpan).toContainText(REPLAYED_CLAUDE_MODEL);
    await expect(modelSpan).toContainText(/\d+ tokens/);
    const evidence = page.getByRole('listitem').filter({ hasText: 'model.called' });
    await expect(evidence).toContainText('step:respond');
    await expect(page.getByText(/^[1-9]\d* immutable decision record\(s\)/)).toBeVisible();
    await expectNoWcagViolations(page, 'the trace page');

    const scoresBefore = await page.getByText(/^\d+ score\(s\) from built-in/).textContent();
    await page.getByRole('button', { name: 'Run auto-eval' }).click();
    await expect(page.getByText(/^\d+ score\(s\) from built-in/)).not.toHaveText(scoresBefore ?? '');
    await expect(page.getByText('No eval scores yet')).toBeHidden();
    await expect(page.getByText('p99_latency_ms')).toBeVisible();
    await expectNoWcagViolations(page, 'the trace page with its scores');

    // An admin adds a precondition the server enforces; a program the operator did not allow is refused.
    await page.goto(`/app/capabilities/${seeded.capabilityId}/preconditions`);
    await expect(page.getByText(/stops the invocation with PRECONDITION_FAILED/)).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill('Database reachable');
    await page.getByLabel('Command', { exact: true }).fill('/usr/bin/pg_isready -h localhost');
    await page.getByRole('button', { name: 'Create precondition' }).click();
    await expect(page.getByText('Create failed', { exact: true })).toBeVisible();
    await page.getByLabel('Command', { exact: true }).fill('/usr/bin/true');
    await page.getByRole('button', { name: 'Create precondition' }).click();
    await expect(page.getByRole('cell', { name: 'Database reachable', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('cell', { name: 'Database reachable', exact: true })).toBeVisible();
    await expectNoWcagViolations(page, 'the preconditions page');
    await page.getByRole('switch', { name: 'Enable Database reachable' }).click();
    await expect(page.getByRole('switch', { name: 'Enable Database reachable' })).toHaveAttribute('aria-checked', 'false');

    // A precondition that fails refuses the next run; a streaming caller is told which one before the stream ends.
    await page.getByLabel('Name', { exact: true }).fill('Service up');
    await page.getByLabel('Command', { exact: true }).fill('/usr/bin/false');
    await page.getByRole('button', { name: 'Create precondition' }).click();
    await expect(page.getByRole('cell', { name: 'Service up', exact: true })).toBeVisible();
    const streamed = await page.request.post('/api/executions', {
      headers: { ...headers, accept: 'text/event-stream' },
      data: { manifestHash: seeded.manifestHash, inputs: { input: CITY_QUESTION }, preview: true },
    });
    expect(streamed.headers()['content-type']).toContain('text/event-stream');
    const frames = (await streamed.text()).split('\n\n').filter((block) => block.trim() !== '');
    expect(frames).toHaveLength(2);
    expect(frames[0]).toContain('event: error');
    const refusal = JSON.parse(/^data: (.*)$/m.exec(frames[0] ?? '')?.[1] ?? '{}') as { data?: Record<string, unknown> };
    expect(refusal.data).toMatchObject({
      event: 'run_refused',
      code: 'PRECONDITION_FAILED',
      message: 'precondition "Service up" did not pass: exited with code 1',
      precondition: { name: 'Service up', outcome: 'failed' },
    });
    expect(frames[1]).toContain('"event":"done"');
    await page.reload();
    await expect(page.getByRole('row').filter({ hasText: 'Service up' })).toContainText('Failed');
    await page.getByRole('switch', { name: 'Enable Service up' }).click();
    await expect(page.getByRole('switch', { name: 'Enable Service up' })).toHaveAttribute('aria-checked', 'false');
  });
});
