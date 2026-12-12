import { expect, request, test, type Route } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';

/** Long enough for several of the page's two-second reads of a running run. */
const POLLED_TIMEOUT_MS = 10_000;

/** A suite run as the server reports it; only the fields this spec changes are named. */
type SuiteRunBody = { status: string; completedTrials: number; finishedAt: string | null; error: string | null } & Record<string, unknown>;

test.describe('tier 21: suite runs graded on the server', () => {
  test('starts a suite run that the server grades, shows its progress, and picks a running run back up to cancel it', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('E2E base URL is required');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Tier 21 Org ${stamp}`, adminEmail: `tier-21-${stamp}@promptsheon.test` });
    const api = await request.newContext({ baseURL });
    const headers = { Authorization: `Bearer ${admin.apiKey}` };
    const workspace = await api.post('/api/workspaces', { headers, data: { name: `Tier 21 ${stamp}`, organization: admin.orgName } });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();
    const project = await api.post('/api/projects', { headers, data: { workspaceId: ((await workspace.json()) as { id: string }).id, name: 'Reviews', description: '' } });
    expect(project.ok(), await project.text()).toBeTruthy();
    const capability = await api.post('/api/capabilities', { headers, data: { projectId: ((await project.json()) as { id: string }).id, name: 'Greeter', description: '' } });
    expect(capability.ok(), await capability.text()).toBeTruthy();
    const suite = await api.post('/api/eval-suites', {
      headers,
      data: {
        capabilityId: ((await capability.json()) as { id: string }).id,
        name: 'Greets',
        initialGraders: [{ name: 'hello', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'hello', field: 'output' } }],
      },
    });
    expect(suite.ok(), await suite.text()).toBeTruthy();
    const suiteId = ((await suite.json()) as { suite: { id: string } }).suite.id;
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto(`/app/eval/suites/${suiteId}`);

    // The real server grades the page's sample trial in the background; the page follows the run to its end.
    const started = page.waitForResponse((response) => response.url().endsWith(`/api/eval-suites/${suiteId}/run`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    expect((await started).status()).toBe(202);
    const progress = page.getByRole('region', { name: 'Selected run progress' });
    await expect(progress).toContainText('1 of 1 trials graded');
    // The page reads the run every two seconds, so a loaded machine may need more than one read.
    await expect(progress).toContainText('completed', { timeout: POLLED_TIMEOUT_MS });
    await expect(progress.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);

    // A run still grading when the page opens is picked back up. Grading the
    // sample takes milliseconds, so the server's answers are held at "running"
    // here until the cancel; the server side of a cancel is covered by
    // packages/server/test/eval-run-lifecycle.test.ts.
    let cancelled = false;
    let graded = 0;
    let cancelRequests = 0;
    const asRunning = (run: SuiteRunBody): SuiteRunBody =>
      cancelled
        ? { ...run, status: 'cancelled', completedTrials: graded, error: `cancelled by ${admin.userId}` }
        : { ...run, status: 'running', completedTrials: graded, finishedAt: null, error: null };
    const holdRunning = async (route: Route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { items?: SuiteRunBody[]; run?: SuiteRunBody; results?: unknown[] };
      if (body.items) await route.fulfill({ response, json: { items: body.items.map(asRunning) } });
      else if (body.run) await route.fulfill({ response, json: { run: asRunning(body.run), results: [] } });
      else await route.fulfill({ response });
    };
    await page.route(`**/api/eval-suites/${suiteId}/runs`, holdRunning);
    await page.route(`**/api/eval-suites/${suiteId}/runs/**`, async (route) => {
      if (route.request().method() !== 'POST') return holdRunning(route);
      cancelRequests += 1;
      cancelled = true;
      const response = await route.fetch();
      const body = (await response.json()) as { run: SuiteRunBody };
      await route.fulfill({ response, json: { run: asRunning(body.run) } });
    });
    await page.reload();

    const reattached = page.getByRole('region', { name: 'Selected run progress' });
    await expect(reattached).toContainText('0 of 1 trials graded');
    await expect(reattached).toContainText('running');
    await expectNoWcagViolations(page, 'the suite page with a run in progress');

    // The page reads the run again while it runs, so its progress moves on its own.
    graded = 1;
    await expect(reattached).toContainText('1 of 1 trials graded', { timeout: POLLED_TIMEOUT_MS });

    await reattached.getByRole('button', { name: 'Cancel run' }).click();
    await expect(reattached).toContainText('cancelled');
    await expect(reattached).toContainText(`Cancelled: cancelled by ${admin.userId}`);
    await expect(reattached.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);
    expect(cancelRequests).toBe(1);
  });
});
