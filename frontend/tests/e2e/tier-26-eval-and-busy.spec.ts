import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page, type Route } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';

// What the console says about eval runs whose results are not on screen yet
// or are gone, about a release evaluation that started afresh, and about
// export downloads that meet a busy database or a signature naming no key.
// Reaching these states with the real server takes an interrupted release
// evaluation, a retention sweep or a locked database, so the API's answers are
// stubbed here in the shapes the server sends; the server side is covered by
// packages/server/test/eval-run-resume.test.ts, busy-atomic-writes.test.ts and
// export-signing.test.ts, and the client's retry policy by
// frontend/src/lib/busy-retry.test.mjs. Tier 27 reaches a busy write and a
// release evaluation that started afresh on the real server.

const SIGNATURE = 'c2lnbmF0dXJlLWJ5dGVz';
const KEY_ID = 'ed25519:0123456789abcdef';
const signedHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'x-promptsheon-signature': SIGNATURE,
  'x-promptsheon-signature-key-id': KEY_ID,
  'x-promptsheon-signature-algorithm': 'ed25519',
};

/** What the server says when a request's database stayed locked past its busy timeout. */
const BUSY_MESSAGE = 'the database is busy; retry the request shortly';
const busyRefusal = {
  status: 503,
  headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '1' },
  body: JSON.stringify({ error: { code: 'DATABASE_BUSY', message: BUSY_MESSAGE, nothingKept: true } }),
};
/** Requests one download makes when every answer is busy: the first and the client's three retries. */
const BUSY_ATTEMPTS = 4;
/** Long enough for the client's three one-second retries and the page's update after them. */
const BUSY_TIMEOUT_MS = 10_000;

const RELEASE_ID = 'rel-e2e-26';
const FRESH_START_REASON = 'the dataset changed after the interrupted evaluation started';

async function signedIn(page: Page, baseURL: string | undefined, name: string): Promise<void> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  await clearClientState(page);
  await seedSession(page, admin);
}

/** An eval run as the run lists report it (naming what it evaluated), with `overrides` applied. */
function evalRun(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, releaseId: RELEASE_ID, datasetId: 'dataset-e2e-26-reviews', source: 'release', scorer: 'deterministic', score: 0.5,
    passed: 1, failed: 1, total: 3, status: 'passed', startedAt: '2026-12-12T10:00:00.000Z', finishedAt: '2026-12-12T10:01:00.000Z',
    startedBy: 'u-admin', error: null,
    capabilityId: 'cap-e2e-26', capabilityName: 'Review tagger', releaseVersion: 1, releaseEnvironment: 'staging', datasetName: 'reviews', datasetSealed: false,
    ...overrides,
  };
}

/** A case result with the case it scored: its input and the answer it expected. */
function evalResult(runId: string, seq: number) {
  return {
    id: `${runId}-r${seq}`, runId, caseId: `case-${seq}`, seq, passed: seq % 2 === 0, actual: `answer ${seq}`, error: '', latencyMs: 12,
    case: { inputs: `{"review":"review ${seq}"}`, expected: `"expected ${seq}"`, description: `case about review ${seq}` },
  };
}

/** Answers the run page's reads of `run` and, through `results`, of its results. */
async function serveRun(page: Page, run: ReturnType<typeof evalRun>, results: (route: Route) => Promise<void>): Promise<void> {
  await page.route((url) => url.pathname === `/api/eval-runs/${run.id}`, (route) => route.fulfill({ status: 200, json: run }));
  await page.route((url) => url.pathname === `/api/eval-runs/${run.id}/results`, results);
}

/** The Cases card on the eval run page. */
function casesCard(page: Page) {
  return page.locator('div.rounded-xl').filter({ has: page.getByText('Cases', { exact: true }) });
}

function record(id: string, occurredAt: string) {
  return {
    id, eventType: 'model.called', schemaVersion: '1.0', occurredAt, organizationId: 'org-e2e', correlationId: `c-${id}`,
    traceId: null, executionId: null, agentHash: null, stepId: null, retentionClass: 'standard', payload: {}, payloadHash: 'h', createdAt: occurredAt,
  };
}

/** An evidence export page with bytes no JSON.stringify would produce, so a re-serialized save would differ. */
const servedExport = `{"schemaVersion":"1.0",  "organizationId":"org-e2e","exportedAt":"2026-12-12T10:00:00.000Z","cursor":null,"nextCursor":null,"items":[${JSON.stringify(record('e-1', '2026-12-12T10:00:00.000Z'))}]}`;

/** Every download the page starts, by suggested file name, from now on. */
function recordDownloads(page: Page): Map<string, Download> {
  const seen = new Map<string, Download>();
  page.on('download', (download) => seen.set(download.suggestedFilename(), download));
  return seen;
}

async function bytesOf(download: Download | undefined): Promise<string> {
  if (!download) throw new Error('download missing');
  return readFile(await download.path(), 'utf8');
}

async function openEvidence(page: Page): Promise<void> {
  await page.route('**/api/evidence?*', (route) => route.fulfill({ status: 200, json: { items: [record('e-1', '2026-12-12T10:00:00.000Z')], total: 1, nextCursor: null } }));
  await page.goto('/app/evidence');
  await expect(page.getByText('model.called').first()).toBeVisible();
}

test.describe('tier 26: eval results states, fresh starts, and downloads on a busy database', () => {
  test('a running run says its results are loading, not "0 of N", until they are read', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 loading');
    const run = evalRun('run-e2e-26-loading', { status: 'running', finishedAt: null, passed: 0, failed: 0, score: 0 });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let resultReads = 0;
    await serveRun(page, run, async (route) => {
      resultReads += 1;
      await released;
      await route.fulfill({ status: 200, json: { items: [evalResult(run.id, 1), evalResult(run.id, 2)] } });
    });

    await page.goto(`/app/eval/${run.id}`);
    const progress = page.getByRole('region', { name: 'Run progress' });
    await expect(progress).toContainText('Reading scored cases…');
    await expect(page.getByRole('status').filter({ hasText: 'Loading results…' })).toBeVisible();
    await expect(casesCard(page)).toContainText('—');
    await expect(casesCard(page)).toContainText('Loading results…');
    await expect(page.getByRole('main')).not.toContainText('0 of 3');
    expect(resultReads).toBeGreaterThan(0);
    await expectNoWcagViolations(page, 'the eval run page while its results load');

    release();
    await expect(progress).toContainText('2 of 3 cases scored');
    await expect(casesCard(page)).toContainText('2');
    await expect(casesCard(page)).not.toContainText('—');
    await expect(page.getByText('answer 2')).toBeVisible();
    // Each case shows its input and the answer it expected next to the agent's answer.
    const secondCase = page.getByRole('row').filter({ hasText: 'answer 2' });
    await expect(secondCase).toContainText('{"review":"review 2"}');
    await expect(secondCase).toContainText('expected 2');
    await expect(secondCase).toContainText('case about review 2');
  });

  test('a run whose results retention deleted shows them deleted, and the Cases card counts nothing', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 purged');
    const run = evalRun('run-e2e-26-purged', { resultsPurgedAt: '2026-12-12T12:00:00.000Z' });
    // The sweep deletes the rows, so the server answers an empty list.
    await serveRun(page, run, (route) => route.fulfill({ status: 200, json: { items: [] } }));

    await page.goto(`/app/eval/${run.id}`);
    await expect(page.getByText('Results deleted', { exact: true })).toBeVisible();
    await expect(page.getByText(/Retention deleted this run's per-case results/)).toBeVisible();
    const cases = casesCard(page);
    await expect(cases).toContainText('Results deleted by retention');
    await expect(cases.getByText('—', { exact: true })).toBeVisible();
    await expect(cases.getByText('0', { exact: true })).toHaveCount(0);
    await expectNoWcagViolations(page, 'the eval run page with purged results');
  });

  test('a release evaluation that started afresh says why on its run, the eval list and the capability eval list', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 fresh');
    const fresh = evalRun('run-e2e-26-fresh', { freshStartReason: FRESH_START_REASON });
    const plain = evalRun('run-e2e-26-plain', { startedAt: '2026-12-11T10:00:00.000Z' });
    await serveRun(page, fresh, (route) => route.fulfill({ status: 200, json: { items: [evalResult(fresh.id, 1)] } }));
    await page.route((url) => url.pathname === '/api/eval-runs', (route) => route.fulfill({ status: 200, json: { items: [fresh, plain] } }));

    await page.goto(`/app/eval/${fresh.id}`);
    const note = page.getByRole('region', { name: 'Started afresh' });
    await expect(note).toContainText(`could not be continued: ${FRESH_START_REASON}.`);
    await expectNoWcagViolations(page, 'the eval run page of a run started afresh');

    const sealedRun = evalRun('run-e2e-26-sealed', { datasetName: 'reviews-holdout', datasetSealed: true, startedAt: '2026-12-10T10:00:00.000Z' });
    await page.route((url) => url.pathname === '/api/eval-runs', (route) => route.fulfill({ status: 200, json: { items: [fresh, plain, sealedRun] } }));
    await page.goto('/app/eval');
    await expect(page.getByText('3 runs')).toBeVisible();
    // Runs name their release and dataset, and mark a sealed dataset.
    await expect(page.getByRole('link', { name: 'Review tagger v1 · staging' }).first()).toHaveAttribute('href', `/app/releases/${RELEASE_ID}`);
    const sealedRow = page.getByRole('row').filter({ hasText: 'reviews-holdout' });
    await expect(sealedRow).toContainText('Sealed');
    await expect(page.getByRole('main')).not.toContainText('dataset-e2e-26-reviews');
    // Only the run that started afresh carries the note.
    await expect(page.getByText(`Started afresh: ${FRESH_START_REASON}`)).toHaveCount(1);
    await expectNoWcagViolations(page, 'the eval list with a run started afresh');

    const release = {
      id: RELEASE_ID, capabilityId: 'cap-e2e-26', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'staging', status: 'review',
      approvedBy: '', replacesReleaseId: null, createdAt: '2026-12-12T09:00:00.000Z', createdBy: 'u-admin', activatedAt: null, canaryPercent: 0,
    };
    await page.route('**/api/releases?*', (route) => route.fulfill({ status: 200, json: { items: [release] } }));
    await page.route('**/api/datasets?*', (route) => route.fulfill({ status: 200, json: { items: [], total: 0 } }));
    await page.route('**/api/eval/evaluators', (route) => route.fulfill({ status: 200, json: { evaluators: ['deterministic'] } }));
    await page.route('**/api/eval-runs?*', (route) => {
      expect(new URL(route.request().url()).searchParams.get('releaseId')).toBe(RELEASE_ID);
      return route.fulfill({ status: 200, json: { items: [fresh, plain] } });
    });
    await page.goto('/app/capabilities/cap-e2e-26/eval');
    await expect(page.getByText('2 recorded')).toBeVisible();
    // A release evaluation's runs are told apart by their dataset.
    await expect(page.getByRole('row').filter({ hasText: 'reviews' })).toHaveCount(2);
    await expect(page.getByRole('link', { name: 'v1 · staging' }).first()).toBeVisible();
    await expect(page.getByText(`Started afresh: ${FRESH_START_REASON}`)).toHaveCount(1);
    // Each run's score bar is named and reads its value, not an indeterminate bar.
    await expect(page.getByRole('progressbar', { name: 'Score of run run-e2e-26-f' })).toHaveAttribute('aria-valuenow', '50');
    await expectNoWcagViolations(page, 'the capability eval list with a run started afresh');
  });

  test('an evidence export refused once as busy is retried after Retry-After and saves the second answer byte for byte', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 busy once');
    const sentAt: number[] = [];
    await page.route('**/api/evidence/export?*', (route) => {
      sentAt.push(Date.now());
      return route.fulfill(sentAt.length === 1 ? busyRefusal : { status: 200, headers: signedHeaders, body: servedExport });
    });
    await openEvidence(page);

    const saved = recordDownloads(page);
    await page.getByRole('button', { name: 'Export JSON' }).click();
    await expect(page.getByRole('main').getByRole('status')).toContainText('Evidence export downloaded: 1 records.', { timeout: BUSY_TIMEOUT_MS });
    await expect.poll(() => saved.size).toBe(2);
    expect(await bytesOf(saved.get('promptsheon-evidence.json'))).toBe(servedExport);
    const sidecar = JSON.parse(await bytesOf(saved.get('promptsheon-evidence.json.sig'))) as { keyId: unknown };
    expect(sidecar).toEqual({ algorithm: 'ed25519', keyId: KEY_ID, signature: SIGNATURE });
    expect(sidecar.keyId).not.toBeNull();
    expect(sentAt).toHaveLength(2);
    // Retry-After: 1 is waited out before the second request.
    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(900);
  });

  test('a download still busy after every retry saves nothing and says the database is busy', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 busy always');
    let exportRequests = 0;
    await page.route('**/api/evidence/export?*', (route) => {
      exportRequests += 1;
      return route.fulfill(busyRefusal);
    });
    await openEvidence(page);

    const saved = recordDownloads(page);
    await page.getByRole('button', { name: 'Export JSON' }).click();
    const alert = page.getByRole('main').getByRole('alert');
    await expect(alert).toContainText('The evidence export could not be generated.', { timeout: BUSY_TIMEOUT_MS });
    await expect(alert).toContainText(BUSY_MESSAGE);
    expect(exportRequests).toBe(BUSY_ATTEMPTS);
    expect(saved.size).toBe(0);
    await expectNoWcagViolations(page, 'the evidence page after a busy export');

    // The audit report is a download too, read through the page's query.
    let reportRequests = 0;
    await page.route('**/api/audit/report*', (route) => {
      reportRequests += 1;
      return route.fulfill(busyRefusal);
    });
    await page.goto('/app/audit/reports');
    await page.getByRole('button', { name: 'Generate report' }).click();
    await expect(page.getByText('Unable to load this view')).toBeVisible({ timeout: BUSY_TIMEOUT_MS });
    await expect(page.getByRole('main')).toContainText(BUSY_MESSAGE);
    await expect(page.getByRole('main')).not.toContainText('The Promptsheon API is unavailable');
    expect(reportRequests).toBe(BUSY_ATTEMPTS);
    await expectNoWcagViolations(page, 'the audit reports page after a busy report');
  });

  test('a signed download that names no signing key is refused, not saved', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 no key');
    const keylessHeaders: Record<string, string> = { ...signedHeaders };
    delete keylessHeaders['x-promptsheon-signature-key-id'];
    await page.route('**/api/evidence/export?*', (route) => route.fulfill({ status: 200, headers: keylessHeaders, body: servedExport }));
    await openEvidence(page);

    const saved = recordDownloads(page);
    await page.getByRole('button', { name: 'Export JSON' }).click();
    const alert = page.getByRole('main').getByRole('alert');
    await expect(alert).toContainText('The server signed the evidence export without naming its signing key.');
    await expectNoWcagViolations(page, 'the evidence page after a keyless signature');
    expect(saved.size).toBe(0);

    let reportRequests = 0;
    await page.route('**/api/audit/report*', (route) => {
      reportRequests += 1;
      return route.fulfill({ status: 200, headers: keylessHeaders, body: '{}' });
    });
    await page.goto('/app/audit/reports');
    await page.getByRole('button', { name: 'Generate report' }).click();
    await expect(page.getByRole('main')).toContainText('The server signed the audit report without naming its signing key.');
    // A refused answer is not asked for again: the same answer would be refused the same way.
    expect(reportRequests).toBe(1);
    await expect(page.getByRole('button', { name: 'Download signed JSON' })).toHaveCount(0);
    expect(saved.size).toBe(0);
  });

  test('audit report pages read across midnight UTC all download under page 1\'s date', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 26 audit dates');
    const reportPage = (cursor: string | null, nextCursor: string | null, entryId: string, generatedAt: string) => ({
      id: `rpt-${entryId}`, generatedAt, generatedBy: 'u-admin', organizationId: 'org-e2e', range: { from: null, to: null },
      filters: { limit: 1000 }, cursor, nextCursor, entryCount: 1, chainValid: true, chainHead: 'head', chainVerifiedAt: generatedAt,
      signature: { algorithm: 'sha256', value: 'abc' },
      entries: [{ id: entryId, timestamp: '2026-12-12T09:00:00.000Z', actor: 'u-admin', action: 'manifest.save', resource: `resource-${entryId}`, details: '{}' }],
    });
    // Page 1 is generated just before midnight UTC and the pages after it just after.
    const pages: Record<string, ReturnType<typeof reportPage>> = {
      first: reportPage(null, 'audit-cursor-2', 'a-1', '2026-12-12T23:59:58.000Z'),
      'audit-cursor-2': reportPage('audit-cursor-2', 'audit-cursor-3', 'a-2', '2026-12-13T00:00:01.000Z'),
      'audit-cursor-3': reportPage('audit-cursor-3', null, 'a-3', '2026-12-13T00:00:03.000Z'),
    };
    await page.route('**/api/audit/report*', (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor') ?? 'first';
      const body = pages[cursor];
      if (!body) return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'no such page' } } });
      return route.fulfill({ status: 200, headers: signedHeaders, body: JSON.stringify(body, null, 1) });
    });

    await page.goto('/app/audit/reports');
    await page.getByRole('button', { name: 'Generate report' }).click();
    await expect(page.getByText('resource-a-1')).toBeVisible();
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page.getByText('resource-a-2')).toBeVisible();

    const saved = recordDownloads(page);
    await page.getByRole('button', { name: 'Download page 2' }).click();
    await expect.poll(() => [...saved.keys()].sort()).toEqual(['audit-report-org-e2e-2026-12-12.page-2.json', 'audit-report-org-e2e-2026-12-12.page-2.json.sig']);
    expect(await bytesOf(saved.get('audit-report-org-e2e-2026-12-12.page-2.json'))).toBe(JSON.stringify(pages['audit-cursor-2'], null, 1));

    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page.getByText('resource-a-3')).toBeVisible();
    await page.getByRole('button', { name: 'Download page 3' }).click();
    await expect.poll(() => saved.has('audit-report-org-e2e-2026-12-12.page-3.json')).toBe(true);
    expect(await bytesOf(saved.get('audit-report-org-e2e-2026-12-12.page-3.json'))).toBe(JSON.stringify(pages['audit-cursor-3'], null, 1));
    expect([...saved.keys()].some((name) => name.includes('2026-12-13'))).toBe(false);
  });
});
