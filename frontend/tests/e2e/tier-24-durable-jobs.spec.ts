import { expect, test, type Page, type Route } from '@playwright/test';
import { blankManifest, leafManifest } from '@promptsheon/shared/manifest-draft';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';
import { toast } from './helpers/toast';

// Compiles, curations, replays and the editor's preview runs are durable jobs
// that spend on Claude, which the e2e tier never calls; so the server's
// answers about them are held at "running" here, then ended or cancelled as
// the server answers. What this tier covers is the page: the progress it
// shows, the Cancel button, picking the job up after a reload, a refused
// cancel, and the result once the job ends. The server side (starting under
// Prefer: respond-async, who may cancel, the latest job, results and
// failures) is covered by packages/server/test/model-tasks.test.ts,
// editor-runs.test.ts and execution-replay.test.ts.

const NOW = Date.parse('2026-12-13T10:00:00Z');
const HASH = 'b'.repeat(64);
const COMPILE_JOB = '3f1c2b9e-0d4a-4c7e-9a51-6b2f8e1d7c01';
const CURATION_JOB = '3f1c2b9e-0d4a-4c7e-9a51-6b2f8e1d7c02';
const EXECUTION_ID = '3f1c2b9e-0d4a-4c7e-9a51-6b2f8e1d7c03';
const REPLAY_ID = '3f1c2b9e-0d4a-4c7e-9a51-6b2f8e1d7c04';
const PREVIEW_ID = '3f1c2b9e-0d4a-4c7e-9a51-6b2f8e1d7c05';
const MODEL_TASK_FORBIDDEN = 'only the person who asked for this task, or an admin, may cancel it';
const RUN_FORBIDDEN = 'only the person who started this run, or an admin, may cancel it';

type JobState = 'running' | 'completed' | 'cancelled';
type NodeProgress = { nodeId: string; status: 'running' | 'completed' };

/** Bootstraps an organization and opens a session for its admin. */
async function signedIn(page: Page, baseURL: string | undefined, name: string): Promise<SessionInfo> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  await clearClientState(page);
  await seedSession(page, admin);
  return admin;
}

const iso = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();
const ended = (state: JobState) => (state === 'running' ? null : iso(5_000));

/** A manifest with two nodes, as the compiler and the editor hold one. */
function twoNodeManifest() {
  return {
    ...blankManifest(iso()),
    id: 'e2e-durable-jobs',
    nodes: [leafManifest({ id: 'n1', name: 'Classify', goal: 'Classify the request.' }, iso()), leafManifest({ id: 'n2', name: 'Respond', goal: 'Draft a reply.' }, iso())],
    edges: [{ id: 'e1', from: 'n1', to: 'n2', mapping: {} }],
  };
}

/** A model task (compile, curation) as `GET /api/model-tasks/:jobId` answers it. */
function modelTask(jobId: string, task: 'compile' | 'knowledge-curation', state: JobState, startedBy: string, result: unknown = null) {
  return {
    jobId, task, state, startedBy, createdAt: iso(), startedAt: iso(500), completedAt: ended(state),
    progress: { modelCalls: 2, spentUsd: 0.0123 }, result: state === 'completed' ? result : null, failure: null, error: state === 'cancelled' ? 'cancelled' : null,
  };
}

/** A manifest run (an editor preview, a replay) as `GET /api/executions/:id/run` answers it. */
function manifestRun(executionId: string, state: JobState, startedBy: string, nodes: NodeProgress[], replayOf: string | null = null) {
  return {
    executionId, manifestHash: HASH, environment: 'dev', preview: replayOf === null, replayOf, state, startedBy,
    createdAt: iso(), startedAt: iso(500), completedAt: ended(state), progress: { nodes },
    result: state === 'completed'
      ? { executionId, manifestHash: HASH, status: 'completed', startedAt: iso(500), endedAt: iso(5_000), nodeResults: { n1: { output: 'billing' }, n2: { output: 'Thanks' } }, totalCost: 0.002, totalLatencyMs: 4_500, totalTokens: 40, pickedReleaseId: null, preview: replayOf === null }
      : null,
    error: state === 'cancelled' ? 'cancelled' : null,
  };
}

/** A recorded execution as `GET /api/executions/:id` answers it. */
function execution(id: string, replayOf: string | null) {
  return {
    id, capabilityVersionId: null, timestamp: iso(), inputs: JSON.stringify({ input: 'Where is my refund?' }), outputs: JSON.stringify({ n2: 'Thanks' }),
    model: 'claude-haiku', provider: 'anthropic', latencyMs: 4_500, costUsd: 0.002, promptTokens: 30, completionTokens: 10, totalTokens: 40,
    error: '', traceId: `trace-${id}`, environment: 'dev', replayOf, replayCount: replayOf === null ? 1 : 0, inputHash: null,
  };
}

/** An execution's replay as `GET /api/executions/:id/replays/latest` answers it: its run and, once it completed, the diff. */
function replay(state: JobState, startedBy: string) {
  const nodes: NodeProgress[] = state === 'running' ? [{ nodeId: 'n1', status: 'completed' }, { nodeId: 'n2', status: 'running' }] : [{ nodeId: 'n1', status: 'completed' }, { nodeId: 'n2', status: 'completed' }];
  return {
    originalExecutionId: EXECUTION_ID,
    run: manifestRun(REPLAY_ID, state, startedBy, nodes, EXECUTION_ID),
    result: state === 'completed'
      ? {
        replayExecutionId: REPLAY_ID, outcome: 'diverged', original: execution(EXECUTION_ID, null), replayed: execution(REPLAY_ID, EXECUTION_ID),
        diff: { addedNodes: [], removedNodes: [], changedNodes: [{ nodeId: 'n2', originalOutput: 'Thanks', replayOutput: 'Thank you' }], totalCostDeltaUsd: 0, totalLatencyDeltaMs: 0 },
      }
      : null,
  };
}

/** An alert of the page's own; Next.js's route announcer is an empty alert too. */
const alertSaying = (page: Page, text: string) => page.getByRole('alert').filter({ hasText: text });

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });

/** Matches a request to the API path exactly, whatever its query string. */
const apiPath = (path: string) => (url: URL) => url.pathname === path;

/** Answers `GET /api/model-tasks/latest` with `task`, only when the page asks for exactly the tasks it should. */
function latestOf(tasks: string, task: () => unknown) {
  return (route: Route) => json(route, { task: new URL(route.request().url()).searchParams.get('tasks') === tasks ? task() : null });
}

/** A cancel route that refuses the first cancel as the server refuses a member who may not, then accepts. */
function refusingOnce(message: string, code: string, onAccept: () => unknown) {
  const urls: string[] = [];
  let refused = false;
  const handler = (route: Route) => {
    urls.push(new URL(route.request().url()).pathname);
    if (!refused) {
      refused = true;
      return json(route, { error: { code, message } }, 403);
    }
    return json(route, onAccept());
  };
  return { urls, handler };
}

test.describe('tier 24: durable compiles, curations, replays and editor runs', () => {
  test('a compile shows its model calls and spend, survives a reload, and is cancelled', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 24 compile cancel');
    let current: ReturnType<typeof modelTask> | null = null;
    const starts: string[] = [];
    // The mode switch's "Compile" is a toggle (aria-pressed); the button that starts a compile is not.
    const modeSwitch = page.getByRole('group', { name: 'Compiler mode' });
    const compileButton = page.getByRole('button', { name: 'Compile', exact: true }).and(page.locator(':not([aria-pressed])'));
    await page.route(apiPath('/api/model-tasks/latest'), latestOf('compile,decompile', () => current));
    await page.route(apiPath(`/api/model-tasks/${COMPILE_JOB}`), (route) => json(route, current));
    await page.route(apiPath('/api/compiler/compile'), (route) => {
      starts.push(route.request().headers()['prefer'] ?? '');
      current = modelTask(COMPILE_JOB, 'compile', 'running', admin.userId);
      return json(route, current, 202);
    });
    const cancel = refusingOnce(MODEL_TASK_FORBIDDEN, 'MODEL_TASK_CANCEL_FORBIDDEN', () => (current = modelTask(COMPILE_JOB, 'compile', 'cancelled', admin.userId)));
    await page.route(apiPath(`/api/model-tasks/${COMPILE_JOB}/cancel`), cancel.handler);

    await page.goto('/app/compiler');
    await expect(modeSwitch.getByRole('button', { name: 'Compile', pressed: true })).toBeVisible();
    await expect(modeSwitch.getByRole('button', { name: 'Decompile', pressed: false })).toBeVisible();
    await page.getByPlaceholder(/Paste a valid manifest JSON/).fill(JSON.stringify(twoNodeManifest()));
    await compileButton.click();
    await expect(page.getByText('2 model calls made, $0.0123 spent')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel compile' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Running…' })).toBeDisabled();
    expect(starts).toEqual(['respond-async']);
    await expectNoWcagViolations(page, 'the compiler page with a compile running');

    // A reload asks the server for the newest compile and picks it up where it stands.
    await page.reload();
    await expect(page.getByText('2 model calls made, $0.0123 spent')).toBeVisible();
    const cancelButton = page.getByRole('button', { name: 'Cancel compile' });
    await expect(cancelButton).toBeVisible();

    await cancelButton.click();
    await expect(alertSaying(page, MODEL_TASK_FORBIDDEN)).toBeVisible();
    await expect(cancelButton).toBeEnabled();

    await cancelButton.click();
    await expect(page.getByText('The compile was cancelled.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel compile' })).toHaveCount(0);
    expect(cancel.urls).toEqual([`/api/model-tasks/${COMPILE_JOB}/cancel`, `/api/model-tasks/${COMPILE_JOB}/cancel`]);
  });

  test('a compile that completes shows the compiled manifest', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 24 compile result');
    let current: ReturnType<typeof modelTask> = modelTask(COMPILE_JOB, 'compile', 'running', admin.userId);
    await page.route(apiPath('/api/model-tasks/latest'), latestOf('compile,decompile', () => current));

    await page.goto('/app/compiler');
    await expect(page.getByRole('button', { name: 'Cancel compile' })).toBeVisible();
    await expect(page.getByText('No output yet')).toBeVisible();

    current = modelTask(COMPILE_JOB, 'compile', 'completed', admin.userId, twoNodeManifest());
    await expect(page.getByText('"id": "e2e-durable-jobs"')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Cancel compile' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Compile', exact: true }).and(page.locator(':not([aria-pressed])'))).toBeVisible();
  });

  test('a curation shows its progress, survives a reload, is cancelled, and announces its drafts when it completes', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 24 curation');
    let current: ReturnType<typeof modelTask> | null = null;
    await page.route(apiPath('/api/model-tasks/latest'), latestOf('knowledge-curation', () => current));
    await page.route(apiPath('/api/knowledge/curate'), (route) => {
      current = modelTask(CURATION_JOB, 'knowledge-curation', 'running', admin.userId);
      return json(route, current, 202);
    });
    const cancel = refusingOnce(MODEL_TASK_FORBIDDEN, 'MODEL_TASK_CANCEL_FORBIDDEN', () => (current = modelTask(CURATION_JOB, 'knowledge-curation', 'cancelled', admin.userId)));
    await page.route(apiPath(`/api/model-tasks/${CURATION_JOB}/cancel`), cancel.handler);

    const curate = async () => {
      await page.getByLabel('Title').first().fill('Refund policy 2027');
      await page.getByLabel('Document text').fill('Refunds are paid within 14 days of a return.');
      await page.getByRole('button', { name: 'Propose concepts' }).click();
    };
    await page.goto('/app/knowledge');
    await curate();
    await expect(page.getByText('2 model calls made, $0.0123 spent')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel curation' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Curating…' })).toBeDisabled();
    await expectNoWcagViolations(page, 'the knowledge page with a curation running');

    await page.reload();
    const cancelButton = page.getByRole('button', { name: 'Cancel curation' });
    await expect(cancelButton).toBeVisible();
    await expect(page.getByText('2 model calls made, $0.0123 spent')).toBeVisible();

    await cancelButton.click();
    await expect(alertSaying(page, MODEL_TASK_FORBIDDEN)).toBeVisible();
    await cancelButton.click();
    await expect(page.getByText('The curation was cancelled.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel curation' })).toHaveCount(0);
    expect(cancel.urls).toEqual([`/api/model-tasks/${CURATION_JOB}/cancel`, `/api/model-tasks/${CURATION_JOB}/cancel`]);

    // A second curation runs to the end: its drafts are announced.
    await curate();
    await expect(page.getByRole('button', { name: 'Cancel curation' })).toBeVisible();
    current = modelTask(CURATION_JOB, 'knowledge-curation', 'completed', admin.userId, { drafts: [{ id: 'policies/refunds', revision: 1, status: 'draft' }], producer: 'curator' });
    await expect(toast(page, '1 draft concept proposed')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Cancel curation' })).toHaveCount(0);
  });

  test('a replay shows the nodes it reached, survives a reload, is cancelled, and links its diff when it completes', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 24 replay');
    let current: ReturnType<typeof replay> | null = null;
    await page.route(apiPath(`/api/executions/${EXECUTION_ID}`), (route) => json(route, execution(EXECUTION_ID, null)));
    await page.route(apiPath(`/api/executions/${EXECUTION_ID}/replays/latest`), (route) => json(route, { replay: current }));
    await page.route(apiPath(`/api/executions/${EXECUTION_ID}/replay`), (route) => {
      current = replay('running', admin.userId);
      return json(route, current, 202);
    });
    const cancel = refusingOnce(RUN_FORBIDDEN, 'RUN_CANCEL_FORBIDDEN', () => {
      current = replay('cancelled', admin.userId);
      return current.run;
    });
    await page.route(apiPath(`/api/executions/${REPLAY_ID}/cancel`), cancel.handler);

    await page.goto(`/app/executions/${EXECUTION_ID}`);
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    const latest = page.getByRole('region', { name: 'Latest replay' });
    await expect(latest).toContainText('1 of 2 nodes reached done');
    await expect(latest.getByRole('button', { name: 'Cancel replay' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Replaying…' })).toBeDisabled();
    await expectNoWcagViolations(page, 'the execution page with a replay running');

    await page.reload();
    await expect(latest).toContainText('1 of 2 nodes reached done');
    const cancelButton = latest.getByRole('button', { name: 'Cancel replay' });
    await cancelButton.click();
    await expect(alertSaying(page, RUN_FORBIDDEN)).toBeVisible();
    await cancelButton.click();
    await expect(latest).toContainText('The replay was cancelled.');
    await expect(latest.getByRole('button', { name: 'Cancel replay' })).toHaveCount(0);
    expect(cancel.urls).toEqual([`/api/executions/${REPLAY_ID}/cancel`, `/api/executions/${REPLAY_ID}/cancel`]);

    // A replay picked up after a reload shows how it compared once it completes.
    current = replay('running', admin.userId);
    await page.reload();
    await expect(latest.getByRole('button', { name: 'Cancel replay' })).toBeVisible();
    current = replay('completed', admin.userId);
    await expect(latest).toContainText('Latest replay diverged on 1 node.', { timeout: 10_000 });
    await expect(latest.getByRole('link', { name: 'Open the replay' })).toHaveAttribute('href', `/app/executions/${REPLAY_ID}`);
    await expect(latest.getByRole('button', { name: 'Cancel replay' })).toHaveCount(0);
  });

  test('an editor preview shows the nodes it reached, survives a reload, and is cancelled', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 24 preview cancel');
    let current: ReturnType<typeof manifestRun> | null = null;
    const running = () => manifestRun(PREVIEW_ID, 'running', admin.userId, [{ nodeId: 'n1', status: 'completed' }, { nodeId: 'n2', status: 'running' }]);
    await page.route(apiPath(`/api/manifests/${HASH}`), (route) => json(route, twoNodeManifest()));
    await page.route(apiPath('/api/executions/latest-run'), (route) => json(route, { run: current }));
    await page.route(apiPath('/api/executions'), (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      current = running();
      return json(route, current, 202);
    });
    const cancel = refusingOnce(RUN_FORBIDDEN, 'RUN_CANCEL_FORBIDDEN', () => (current = manifestRun(PREVIEW_ID, 'cancelled', admin.userId, [{ nodeId: 'n1', status: 'completed' }])));
    await page.route(apiPath(`/api/executions/${PREVIEW_ID}/cancel`), cancel.handler);

    await page.goto(`/app/editor/${HASH}`);
    await page.getByRole('textbox', { name: 'Preview input' }).fill('My parcel arrived damaged.');
    await page.getByRole('button', { name: 'Run preview' }).click();
    const preview = page.getByRole('region', { name: 'Preview run' });
    await expect(preview).toContainText('1 of 2 nodes reached done');
    await expect(preview.getByRole('button', { name: 'Cancel preview run' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run preview' })).toBeDisabled();
    await expectNoWcagViolations(page, 'the editor with a preview run going');

    await page.reload();
    await expect(preview).toContainText('1 of 2 nodes reached done');
    const cancelButton = preview.getByRole('button', { name: 'Cancel preview run' });
    await cancelButton.click();
    await expect(alertSaying(page, RUN_FORBIDDEN)).toBeVisible();
    await cancelButton.click();
    await expect(preview).toContainText('The preview run was cancelled.');
    await expect(preview.getByRole('button', { name: 'Cancel preview run' })).toHaveCount(0);
    expect(cancel.urls).toEqual([`/api/executions/${PREVIEW_ID}/cancel`, `/api/executions/${PREVIEW_ID}/cancel`]);
  });

  test('an editor preview opens its traces when it completes, whether started here or picked up after a reload', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 24 preview result');
    let current: ReturnType<typeof manifestRun> | null = null;
    const nodes: NodeProgress[] = [{ nodeId: 'n1', status: 'running' }];
    await page.route(apiPath(`/api/manifests/${HASH}`), (route) => json(route, twoNodeManifest()));
    await page.route(apiPath('/api/executions/latest-run'), (route) => json(route, { run: current }));
    await page.route(apiPath('/api/executions'), (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      current = manifestRun(PREVIEW_ID, 'running', admin.userId, nodes);
      return json(route, current, 202);
    });

    // Started here.
    await page.goto(`/app/editor/${HASH}`);
    await page.getByRole('textbox', { name: 'Preview input' }).fill('My parcel arrived damaged.');
    await page.getByRole('button', { name: 'Run preview' }).click();
    await expect(page.getByRole('region', { name: 'Preview run' })).toContainText('0 of 1 nodes reached done');
    current = manifestRun(PREVIEW_ID, 'completed', admin.userId, [{ nodeId: 'n1', status: 'completed' }, { nodeId: 'n2', status: 'completed' }]);
    await expect(page).toHaveURL(/\/app\/traces$/, { timeout: 10_000 });
    await expect(toast(page, 'Preview completed')).toContainText('completed · 2 nodes recorded in traces.');

    // Picked up after a reload: the run was going when the editor opened.
    current = manifestRun(PREVIEW_ID, 'running', admin.userId, nodes);
    await page.goto(`/app/editor/${HASH}`);
    await expect(page.getByRole('region', { name: 'Preview run' })).toContainText('0 of 1 nodes reached done');
    await page.reload();
    await expect(page.getByRole('region', { name: 'Preview run' }).getByRole('button', { name: 'Cancel preview run' })).toBeVisible();
    current = manifestRun(PREVIEW_ID, 'completed', admin.userId, [{ nodeId: 'n1', status: 'completed' }, { nodeId: 'n2', status: 'completed' }]);
    await expect(page).toHaveURL(/\/app\/traces$/, { timeout: 10_000 });
    await expect(toast(page, 'Preview completed')).toBeVisible();
  });
});
