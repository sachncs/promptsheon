import { expect, request, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { blankManifest, leafManifest } from '@promptsheon/shared/manifest-draft';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';
import { admitToOrganization, issueMemberApiKey } from './helpers/e2e-database';

// Tier 33: a newcomer's first steps say what they do. Onboarding creates the
// organisation and says a workspace comes next; the control plane leads with
// describing an agent; workspaces and projects are in the main navigation; a
// project page names its project and workspace; settings and the traces cost
// tile read in plain words. Run preview sends the input the person typed,
// prefilled from the agent's dataset, and opens the run it made.
//
// The organisation connects no model, so the preview's one model call fails
// at once and nothing calls Claude: what is checked is the input the request
// carried and the run the page opens, not the model's answer.

const TICKET_EXAMPLE = 'My parcel arrived damaged.';
const TICKET_TYPED = 'Order 4471 never arrived and I need it by Friday.';

interface Seeded {
  admin: SessionInfo;
  api: APIRequestContext;
  headers: { Authorization: string };
  workspace: { id: string; name: string };
  project: { id: string; name: string };
}

async function postJson<T>(seeded: Pick<Seeded, 'api' | 'headers'>, path: string, data: unknown): Promise<T> {
  const response = await seeded.api.post(path, { headers: seeded.headers, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/**
 * An admin with a workspace and a project, created through the API: the
 * shared e2e organisation's admin, or, with `ownOrganization`, the admin of
 * a new organisation no other spec has filled, for a journey that must
 * start from an empty one.
 */
async function seedProject(baseURL: string | undefined, name: string, ownOrganization = false): Promise<Seeded> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const slug = `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}`;
  const operator = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminName: 'Dana Admin', adminEmail: `${slug}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  const admin = ownOrganization ? await adminOfNewOrganization({ api, headers: { Authorization: `Bearer ${operator.apiKey}` } }, name, slug) : operator;
  const headers = { Authorization: `Bearer ${admin.apiKey}` };
  const workspaceName = `Support ${stamp}`;
  const workspace = await postJson<{ id: string }>({ api, headers }, '/api/workspaces', { name: workspaceName });
  const project = await postJson<{ id: string }>({ api, headers }, '/api/projects', { workspaceId: workspace.id, name: 'Reviews', description: '' });
  return { admin, api, headers, workspace: { id: workspace.id, name: workspaceName }, project: { id: project.id, name: 'Reviews' } };
}

/** A new organisation, created by the platform operator, and a new admin of it signed in with their own key. */
async function adminOfNewOrganization(operator: Pick<Seeded, 'api' | 'headers'>, name: string, slug: string): Promise<SessionInfo> {
  const org = await postJson<{ id: string; name: string }>(operator, '/api/orgs', { name: `${name} own Org`, slug: `own-${slug}` });
  const email = `own-${slug}@promptsheon.test`;
  const user = await postJson<{ id: string; name: string }>(operator, '/api/users', { email, name: 'Dana Admin', role: 'admin' });
  admitToOrganization(user.id, org.id, 'admin');
  return {
    userId: user.id, userName: user.name, userEmail: email, orgId: org.id, orgName: org.name,
    apiKey: issueMemberApiKey(user.id, org.id, 'admin'), completedAt: new Date().toISOString(),
  };
}

async function signIn(page: Page, admin: SessionInfo): Promise<void> {
  await clearClientState(page);
  await seedSession(page, admin);
}

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

test.describe('tier 33: first steps', () => {
  test('onboarding creates the organisation and says a workspace comes next', async ({ page }) => {
    // A fresh installation, answered here: the shared e2e server already has its admin.
    await page.route((url) => url.pathname === '/api/bootstrap/status', (route) => json(route, {
      needsAdmin: true, needsLlm: true, provider: null, model: null, adminEmail: null, authEnabled: false,
    }));
    await page.route((url) => url.pathname === '/api/bootstrap/admin', (route) => json(route, {
      user: { id: 'u-33', email: 'ada@example.com', name: 'Ada', role: 'admin' }, org: { id: 'o-33', name: 'Acme AI', slug: 'acme-ai' },
    }, 201));
    await page.route((url) => url.pathname === '/api/bootstrap/validate-llm', (route) => json(route, { ok: true, latencyMs: 12, model: 'claude-haiku-5-5' }));
    await page.route((url) => url.pathname === '/api/bootstrap/llm', (route) => json(route, { ok: true }));

    await clearClientState(page);
    await page.goto('/onboarding');
    await expect(page.getByRole('main')).toContainText('Open the control plane, where you create your first workspace and project.');
    await expect(page.getByRole('main')).not.toContainText('Land in a workspace');
    await page.getByRole('button', { name: 'Begin setup' }).click();

    await expect(page.getByRole('heading', { level: 2, name: 'Your organisation' })).toBeVisible();
    await page.getByLabel('Admin name').fill('Ada');
    await page.getByLabel('Admin email').fill('ada@example.com');
    await page.getByLabel('Organisation name').fill('Acme AI');
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.getByLabel('API key').fill('sk-ant-placeholder');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByRole('heading', { level: 2, name: 'Organisation ready.' })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Next, create a workspace and a project');
    await expect(page.getByRole('main')).not.toContainText('Workspace ready');
    await expectNoWcagViolations(page, 'the onboarding finish step');
  });

  test('a new workspace needs only its name, and the control plane leads with describing an agent', async ({ page, baseURL }) => {
    const seeded = await seedProject(baseURL, 'Tier 33 workspace', true);
    await signIn(page, seeded.admin);

    await page.goto('/app');
    const welcome = page.getByRole('main');
    await expect(welcome.getByRole('link', { name: 'Describe the agent you want' })).toHaveAttribute('href', '/app/intents');
    await expect(welcome).not.toContainText('compile it into an immutable manifest');

    // Workspaces and projects are in the main navigation, not under Settings.
    const nav = page.getByRole('complementary', { name: 'Application navigation' });
    await expect(nav.getByRole('link', { name: 'Workspaces', exact: true })).toHaveAttribute('href', '/app/workspaces');
    await expect(nav.getByRole('link', { name: 'Projects', exact: true })).toHaveAttribute('href', '/app/projects');

    await page.goto('/app/workspaces');
    await expect(page.getByRole('textbox', { name: 'Name' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Organisation label' })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Organisation' })).toHaveCount(0);
    const created = page.waitForRequest((req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/workspaces');
    await page.getByRole('textbox', { name: 'Name' }).fill(`Billing ${Date.now()}`);
    await page.getByRole('button', { name: 'Create workspace' }).click();
    expect(Object.keys((await created).postDataJSON() as Record<string, unknown>)).toEqual(['name']);
    await expect(page).toHaveURL(/\/app\/workspaces\/[^/]+\/projects$/);
    await seeded.api.dispose();
  });

  test('a project page names its project and workspace, with a breadcrumb back', async ({ page, baseURL }) => {
    const seeded = await seedProject(baseURL, 'Tier 33 project');
    await signIn(page, seeded.admin);

    await page.goto(`/app/projects/${seeded.project.id}/capabilities`);
    await expect(page.getByRole('heading', { level: 1, name: seeded.project.name })).toBeVisible();
    await expect(page.getByRole('main')).toContainText(`Project in ${seeded.workspace.name}`);
    const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(breadcrumb.getByRole('link', { name: 'Workspaces' })).toHaveAttribute('href', '/app/workspaces');
    await expect(breadcrumb.getByRole('link', { name: seeded.workspace.name })).toHaveAttribute('href', `/app/workspaces/${seeded.workspace.id}/projects`);
    await expectNoWcagViolations(page, 'the project page with its breadcrumb');
    await seeded.api.dispose();
  });

  test('settings and the traces cost tile read in plain words', async ({ page, baseURL }) => {
    const seeded = await seedProject(baseURL, 'Tier 33 settings');
    const saved = await seeded.api.put('/api/settings/otl.sample_ratio', { headers: seeded.headers, data: { value: 0.5 } });
    expect(saved.ok(), await saved.text()).toBeTruthy();
    await signIn(page, seeded.admin);

    await page.goto('/app/settings');
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText('Zod');
    const other = page.getByRole('table');
    await expect(other).toContainText('Telemetry: Sample ratio');
    // The key stays visible as secondary text, for anyone setting it through the API.
    await expect(other).toContainText('otl.sample_ratio');

    await page.goto('/app/traces');
    await expect(page.getByRole('heading', { level: 1, name: 'Traces' })).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText('SHA256');
    await expect(page.getByRole('main')).toContainText(/average per run|model spend across all runs/);
    await seeded.api.dispose();
  });

  test('Run preview sends the input typed, prefilled from the dataset, and opens the run it made', async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    const seeded = await seedProject(baseURL, 'Tier 33 preview');
    const capability = await postJson<{ id: string }>(seeded, '/api/capabilities', { projectId: seeded.project.id, name: 'Ticket triage', description: '' });
    const dataset = await postJson<{ id: string }>(seeded, '/api/datasets', { capabilityId: capability.id, name: 'dev' });
    await postJson(seeded, `/api/datasets/${dataset.id}/cases`, { inputs: JSON.stringify({ ticket: TICKET_EXAMPLE }), expected: 'damaged parcel', description: 'first case' });
    const now = new Date().toISOString();
    const base = blankManifest(now);
    const manifest = {
      ...base,
      id: 'tier-33-preview',
      context: { ...base.context, inputsSchema: { type: 'object', properties: { ticket: { type: 'string', description: 'The customer message.' } } } },
      evaluation: { ...base.evaluation, datasets: [dataset.id] },
      nodes: [leafManifest({ id: 'n1', name: 'Triage', goal: 'Classify the ticket.' }, now)],
      metadata: { capabilityId: capability.id },
    };
    const { hash } = await postJson<{ hash: string }>(seeded, '/api/manifests', manifest);
    await signIn(page, seeded.admin);

    await page.goto(`/app/editor/${hash}`);
    const ticket = page.getByLabel('ticket');
    await expect(ticket).toHaveValue(TICKET_EXAMPLE);
    await expect(page.getByRole('region', { name: 'Preview input' })).toContainText('Prefilled from the first case of this agent\'s dataset.');
    await expectNoWcagViolations(page, 'the editor with its preview input');

    // Cleared, the preview has nothing to send and is not offered.
    await ticket.fill('');
    await expect(page.getByRole('button', { name: 'Run preview' })).toBeDisabled();

    await ticket.fill(TICKET_TYPED);
    const started = page.waitForRequest((req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/executions');
    await page.getByRole('button', { name: 'Run preview' }).click();
    expect((await started).postDataJSON()).toMatchObject({ manifestHash: hash, preview: true, inputs: { ticket: TICKET_TYPED } });

    // The run fails at once (no model is connected) and the page opens that run's trace, not the traces list.
    await expect(page).toHaveURL(/\/app\/traces\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    const traceRunId = new URL(page.url()).pathname.split('/').pop() ?? '';
    const trace = await seeded.api.get(`/api/traces/${traceRunId}`, { headers: seeded.headers });
    expect(trace.ok(), await trace.text()).toBeTruthy();
    await seeded.api.dispose();
  });
});
