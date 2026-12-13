import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { holdWriteLock, leaveEvalRunAsIfItsServerDied } from './helpers/e2e-database';
import { toast } from './helpers/toast';
import { expectNoWcagViolations } from './helpers/axe';

// The states tier 26 stubs, reached on the real server instead: a write the
// database refuses as busy, a vault purge request and its audit entry, and a
// release evaluation that started afresh. Nothing here routes or rewrites an
// API answer. Where only another process can produce a state, the spec acts as
// that process on the server's own database (helpers/e2e-database.ts): a
// second connection holding the write lock, or a server that died mid-run.

/** What the server says when a request's write stayed locked past its busy timeout. */
const BUSY_MESSAGE = 'the database is busy; retry the request shortly';
/** Requests one write makes when every answer is busy: the first and the client's three retries. */
const BUSY_ATTEMPTS = 4;
/** Long enough for the client's three one-second retries and the page's update after them. */
const BUSY_TIMEOUT_MS = 10_000;
/** The server ends a run whose heartbeat stopped on its next sweep, every 15 s. */
const SWEEP_TIMEOUT_MS = 25_000;
/** A release evaluation's cases end at once here: no model is reachable with the organization's unset key. */
const EVALUATION_TIMEOUT_MS = 15_000;
const DATASETS_CHANGED = 'the capability\'s datasets changed since it started';

interface Seeded {
  admin: SessionInfo;
  api: APIRequestContext;
  headers: { Authorization: string };
}

async function seedAdmin(baseURL: string | undefined, name: string): Promise<Seeded> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  return { admin, api, headers: { Authorization: `Bearer ${admin.apiKey}` } };
}

async function signIn(page: Page, admin: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, admin);
}

async function postJson<T>(seeded: Seeded, path: string, data: unknown): Promise<T> {
  const response = await seeded.api.post(path, { headers: seeded.headers, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

async function getJson<T>(seeded: Seeded, path: string): Promise<T> {
  const response = await seeded.api.get(path, { headers: seeded.headers });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/** Counts the console's requests to `path` with `method`, as the browser sends them. */
function countRequests(page: Page, method: string, path: string): () => number {
  let sent = 0;
  page.on('request', (sentRequest) => {
    if (sentRequest.method() === method && new URL(sentRequest.url()).pathname === path) sent += 1;
  });
  return () => sent;
}

async function secretNames(seeded: Seeded): Promise<string[]> {
  const secrets = await getJson<Array<{ name: string }>>(seeded, `/api/vault/secrets?organizationId=${encodeURIComponent(seeded.admin.orgId)}`);
  return secrets.map((secret) => secret.name);
}

async function openVault(page: Page, name: string, value: string): Promise<void> {
  await page.goto('/app/vault');
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Value', { exact: true }).fill(value);
}

/** A release manifest the server parses; its one model call fails at once, as the organization has no key. */
function releaseManifest(id: string): string {
  const model = { provider: 'anthropic', modelId: 'claude-haiku-4-5', temperature: 0, maxTokens: 16 };
  const runtime = { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 };
  return JSON.stringify({
    id,
    version: 1,
    prompt: { systemPrompt: 'Answer in one word.', userTemplate: '{{input}}' },
    model,
    runtime,
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: {},
    createdAt: '',
    updatedAt: '',
  });
}

interface EvalRunBody { id: string; status: string; freshStartReason?: string }

async function addDatasetWithCase(seeded: Seeded, capabilityId: string, name: string): Promise<void> {
  const dataset = await postJson<{ id: string }>(seeded, '/api/datasets', { capabilityId, name });
  await postJson(seeded, `/api/datasets/${dataset.id}/cases`, { inputs: JSON.stringify({ input: name }), expected: JSON.stringify({ output: name }) });
}

/** A capability with one dataset of one case and a release of it, all created through the API. */
async function seedRelease(seeded: Seeded, name: string): Promise<{ capabilityId: string; releaseId: string }> {
  const workspace = await postJson<{ id: string }>(seeded, '/api/workspaces', { name: `${name} ${Date.now()}`, organization: seeded.admin.orgName });
  const project = await postJson<{ id: string }>(seeded, '/api/projects', { workspaceId: workspace.id, name: 'Reviews', description: '' });
  const capability = await postJson<{ id: string }>(seeded, '/api/capabilities', { projectId: project.id, name: 'Greeter', description: '' });
  await addDatasetWithCase(seeded, capability.id, 'first');
  const release = await postJson<{ id: string }>(seeded, '/api/releases', {
    capabilityId: capability.id, capabilityVersion: 1, capabilityVersionId: null, environment: 'staging', manifest: releaseManifest(`${name}-manifest`),
  });
  return { capabilityId: capability.id, releaseId: release.id };
}

async function runStatus(seeded: Seeded, runId: string): Promise<string> {
  return (await getJson<EvalRunBody>(seeded, `/api/eval-runs/${runId}`)).status;
}

test.describe('tier 27: busy writes, vault purges and fresh evaluation starts on the real server', () => {
  test('a secret write that meets a held write lock is retried, then says the database is busy and keeps nothing', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 27 busy');
    await signIn(page, seeded.admin);
    const writes = countRequests(page, 'POST', '/api/vault/secrets');
    await openVault(page, 'busy-secret', 'busy-value');

    const lock = holdWriteLock();
    try {
      await page.getByRole('button', { name: 'Write secret' }).click();
      const refused = toast(page, 'Write failed');
      await expect(refused).toContainText(BUSY_MESSAGE, { timeout: BUSY_TIMEOUT_MS });
      // The server said it kept nothing, so the console sent the POST again, three times.
      expect(writes()).toBe(BUSY_ATTEMPTS);
      await expectNoWcagViolations(page, 'the vault page after a busy write');
    } finally {
      lock.release();
    }
    expect(await secretNames(seeded)).not.toContain('busy-secret');
    await seeded.api.dispose();
  });

  test('a secret write refused once as busy is retried after the lock is released and stored once', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 27 busy once');
    await signIn(page, seeded.admin);
    const writes = countRequests(page, 'POST', '/api/vault/secrets');
    await openVault(page, 'retried-secret', 'retried-value');

    const lock = holdWriteLock();
    try {
      const firstAnswer = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/vault/secrets' && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Write secret' }).click();
      const refusal = await firstAnswer;
      expect(refusal.status()).toBe(503);
      expect(refusal.headers()['retry-after']).toBe('1');
      expect(await refusal.json()).toEqual({ error: { code: 'DATABASE_BUSY', message: BUSY_MESSAGE, nothingKept: true } });
    } finally {
      lock.release();
    }
    await expect(toast(page, 'Secret stored')).toBeVisible({ timeout: BUSY_TIMEOUT_MS });
    expect(writes()).toBe(2);
    expect((await secretNames(seeded)).filter((name) => name === 'retried-secret')).toHaveLength(1);
    const audit = await getJson<{ entries: Array<{ action: string; details: string }> }>(seeded, '/api/audit?action=vault.secret_set');
    expect(audit.entries.filter((entry) => entry.details.includes('retried-secret'))).toHaveLength(1);
    await seeded.api.dispose();
  });

  test('a vault purge request is on the audit chain and the audit page shows it, never a secret value', async ({ page, baseURL }) => {
    const seeded = await seedAdmin(baseURL, 'Tier 27 purge');
    await signIn(page, seeded.admin);
    await openVault(page, 'purged-secret', 'never-in-the-audit-log');
    await page.getByRole('button', { name: 'Write secret' }).click();
    await expect(toast(page, 'Secret stored')).toBeVisible();

    // The console has no purge control; an operator requests it through the API.
    const purge = await postJson<{ purgeId: string; queuedAt: string }>(seeded, `/api/orgs/${seeded.admin.orgId}/purge`, {});
    expect(purge.purgeId).toMatch(/^[0-9a-f-]{36}$/);
    const verified = await getJson<{ valid: boolean }>(seeded, '/api/audit/verify');
    expect(verified.valid).toBe(true);

    // Every spec bootstraps the same installation's admin, so the organization's log holds other specs'
    // entries too. The log lists the newest first, and the purge request is the newest.
    const entries = await getJson<{ entries: Array<{ action: string; details: string }> }>(seeded, '/api/audit');
    expect(entries.entries[0]?.action).toBe('org.purge.queued');
    expect(entries.entries.some((entry) => entry.action === 'vault.secret_set' && entry.details.includes('purged-secret'))).toBe(true);
    expect(entries.entries.some((entry) => entry.details.includes('never-in-the-audit-log'))).toBe(false);

    await page.goto('/app/audit');
    const purgeRow = page.locator('tbody tr').first();
    await expect(purgeRow).toContainText('org.purge.queued');
    await expect(page.locator('tbody tr').filter({ hasText: 'vault.secret_set' }).first()).toBeVisible();
    await purgeRow.click();
    const drawer = page.getByRole('dialog').filter({ hasText: 'org.purge.queued' });
    await expect(drawer).toContainText(seeded.admin.orgId);
    await expect(drawer).toContainText(purge.purgeId);
    await expect(drawer).toContainText(seeded.admin.userId);
    await expect(drawer).not.toContainText('never-in-the-audit-log');
    await expect(drawer.getByRole('link', { name: 'Run chain verification' })).toHaveAttribute('href', '/api/audit/verify');
    await expectNoWcagViolations(page, 'the audit drawer of a vault purge');

    // A caller without the organization's credentials cannot ask for one.
    const anonymous = await seeded.api.post(`/api/orgs/${seeded.admin.orgId}/purge`, { data: {} });
    expect(anonymous.status()).toBe(401);
    await seeded.api.dispose();
  });

  test('a release evaluation interrupted by a dead server and then given a new dataset starts afresh and says why', async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    const seeded = await seedAdmin(baseURL, 'Tier 27 fresh');
    const { capabilityId, releaseId } = await seedRelease(seeded, 'tier-27-fresh');

    const first = await postJson<{ runs: EvalRunBody[]; freshStartReason?: string }>(seeded, `/api/releases/${releaseId}/evaluate`, {});
    expect(first.freshStartReason).toBeUndefined();
    const interruptedId = first.runs[0]?.id;
    if (!interruptedId) throw new Error('the first evaluation recorded no run');
    await expect.poll(() => runStatus(seeded, interruptedId), { timeout: EVALUATION_TIMEOUT_MS }).not.toBe('running');

    leaveEvalRunAsIfItsServerDied(interruptedId);
    await expect.poll(() => runStatus(seeded, interruptedId), { timeout: SWEEP_TIMEOUT_MS, intervals: [1_000] }).toBe('interrupted');
    // The interrupted evaluation covered one dataset; the capability now has two, so it cannot be continued.
    await addDatasetWithCase(seeded, capabilityId, 'second');

    await signIn(page, seeded.admin);
    await page.goto(`/app/capabilities/${capabilityId}/eval`);
    const started = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/releases/${releaseId}/evaluate`);
    await page.getByRole('button', { name: 'Evaluate release' }).click();
    const answer = (await (await started).json()) as { runs: EvalRunBody[]; freshStartReason?: string };
    expect(answer.freshStartReason).toBe(DATASETS_CHANGED);
    expect(answer.runs).toHaveLength(2);
    await expect(toast(page, 'Release evaluation started')).toContainText(`Started afresh, since the interrupted evaluation could not be continued: ${DATASETS_CHANGED}.`);
    // Both new runs carry the note in the list; the interrupted one does not.
    await expect(page.getByText(`Started afresh: ${DATASETS_CHANGED}`)).toHaveCount(2);

    const freshId = answer.runs[0]?.id;
    if (!freshId) throw new Error('the fresh evaluation recorded no run');
    await page.goto(`/app/eval/${freshId}`);
    await expect(page.getByRole('region', { name: 'Started afresh' })).toContainText(`could not be continued: ${DATASETS_CHANGED}.`);
    await expectNoWcagViolations(page, 'the eval run page of a run the server started afresh');

    await page.goto(`/app/eval/${interruptedId}`);
    await expect(page.getByText('interrupted').first()).toBeVisible();
    await expect(page.getByRole('region', { name: 'Started afresh' })).toHaveCount(0);
    await seeded.api.dispose();
  });
});
