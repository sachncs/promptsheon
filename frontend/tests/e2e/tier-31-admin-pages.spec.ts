import { expect, request, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession } from './helpers/seed-session';
import { claudeTimeout } from './helpers/claude';
import { seedProject } from './helpers/seed-project';
import { seedCityCapability } from './helpers/city-agent';
import { expectNoWcagViolations } from './helpers/axe';

// Tier 31: the organization pages an admin governs from: teams, per-user
// analytics and the mutation proposals waiting for review, each on data
// created through the API. An installation has one organization, which every
// spec of a run signs in to, so each journey names its own data and compares
// figures with what the API answers rather than assuming an empty start.

/** A proposal as a person files it through the API: no candidate is materialised yet. Changes differ per outcome, as the server keeps one proposal per change of a source. */
function proposal(outcome: string, risk: 'low' | 'high'): Record<string, unknown> {
  return {
    sourceHash: 'a'.repeat(64),
    mutationKind: 'prompt',
    changes: { systemPrompt: `Prefer: ${outcome.toLowerCase()}.` },
    rationale: `Rationale for ${outcome.toLowerCase()}`,
    expectedOutcome: outcome,
    risk,
    confidence: 0.75,
  };
}

interface OrgTotals { totals: { runs: number; tokens: number; cost: number; activeDays: number } }

async function getJson<T>(api: APIRequestContext, headers: Record<string, string>, path: string, params: Record<string, number>): Promise<T> {
  const response = await api.get(path, { headers, params });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/** The value of the analytics stat tile labelled `label`. */
function tile(page: Page, label: string): Locator {
  return page.getByText(label, { exact: true }).locator('xpath=following-sibling::div[1]');
}

async function postJson(api: APIRequestContext, headers: Record<string, string>, path: string, data: unknown): Promise<void> {
  const response = await api.post(path, { headers, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
}

test.describe('tier 31: teams, per-user analytics and mutation proposals', () => {
  test('an admin creates a team, and a slug the server refuses keeps the form open with its reason', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Teams Org ${stamp}`, adminEmail: `teams-${stamp}@promptsheon.test` });
    const teamName = `Core platform ${stamp}`;
    const slug = `core-platform-${stamp}`;
    await clearClientState(page);
    await seedSession(page, admin);
    await page.emulateMedia({ reducedMotion: 'reduce' });

    await page.goto('/app/admin/teams');
    await expect(page.getByRole('heading', { level: 1, name: 'Teams + SSO' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Users' }).first()).toHaveAttribute('href', '/app/users');
    const team = page.getByRole('listitem').filter({ hasText: teamName });
    await expect(team).toHaveCount(0);
    await expectNoWcagViolations(page, 'the teams page');

    await page.getByRole('button', { name: 'New team' }).click();
    const create = page.getByRole('button', { name: 'Create', exact: true });
    await expect(create).toBeDisabled();
    await page.getByLabel('Team name').fill(teamName);
    await page.getByLabel('Slug').fill('Core Platform');
    await create.click();
    // The server accepts only lowercase letters, digits and hyphens, and creates nothing.
    await expect(page.locator('.text-destructive')).not.toBeEmpty();
    await expect(page.getByLabel('Team name')).toHaveValue(teamName);
    await expect(team).toHaveCount(0);

    await page.getByLabel('Slug').fill(slug);
    await page.getByLabel('Description').fill('Owns the shared platform');
    await create.click();
    await expect(page.getByLabel('Team name')).toBeHidden();
    await expect(team).toContainText(`slug=${slug} · org=${admin.orgId}`);
    await expect(page.getByText('No teams yet')).toBeHidden();
    await expectNoWcagViolations(page, 'the teams page with a team');

    // The team is kept: a reload lists it again.
    await page.reload();
    await expect(team).toContainText(`slug=${slug}`);
  });

  test('per-user analytics shows the organization\'s totals over the chosen window', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(30_000) + 30_000);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api, headers, projectId } = await seedProject(baseURL, 'Tier 31 totals');
    // At least one run on replayed Claude; the installation's one organization may hold other specs' runs too.
    await seedCityCapability(api, headers, projectId, 'City namer');
    const totals = async (days: number) => getJson<OrgTotals>(api, headers, '/api/analytics/org-totals', { days });
    const actors = async (days: number) => (await getJson<{ items: unknown[] }>(api, headers, '/api/analytics/leaderboard', { days, limit: 25 })).items.length;
    const month = await totals(30);
    expect(month.totals.runs).toBeGreaterThan(0);

    await clearClientState(page);
    await seedSession(page, admin);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/app/admin/analytics');
    await expect(page.getByRole('heading', { level: 1, name: 'Per-user analytics' })).toBeVisible();
    await expect(tile(page, 'Total runs')).toHaveText(String(month.totals.runs));
    await expect(page.getByText(`${month.totals.activeDays} active days`)).toBeVisible();
    await expect(tile(page, 'Total tokens')).toHaveText(/^[1-9][\d.]*[kM]?$/);
    await expect(tile(page, 'Total cost')).toHaveText(/^\$\d+\.\d*[1-9]\d*$/);
    await expect(page.getByText(`${await actors(30)} actors in the last 30 days, ranked by tokens consumed.`)).toBeVisible();
    await expectNoWcagViolations(page, 'the analytics page with runs');

    // A narrower window shows that window's figures.
    const day = await totals(1);
    await page.getByRole('combobox', { name: 'Time range' }).click();
    await page.getByRole('option', { name: 'Last 24h' }).click();
    await expect(page.getByRole('combobox', { name: 'Time range' })).toHaveText('Last 24h');
    await expect(page.getByText(`${await actors(1)} actors in the last 1 days, ranked by tokens consumed.`)).toBeVisible();
    await expect(tile(page, 'Total runs')).toHaveText(String(day.totals.runs));
    await expect(page.getByText(`${day.totals.activeDays} active days`)).toBeVisible();
    await api.dispose();
  });

  // A manifest run started through POST /api/executions records its trace run
  // without the member who started it (packages/server/src/application/
  // execution-service.ts, the `traces.startRun` call leaves out `actorId`), so
  // the leaderboard, which counts runs by member, stays empty. This journey is
  // what the page must do once runs carry their member.
  test.fixme('per-user analytics ranks the member who ran it and shows their usage day by day', async ({ page, baseURL }) => {
    test.setTimeout(claudeTimeout(30_000) + 30_000);
    if (!baseURL) throw new Error('baseURL not provided');
    const { admin, api, headers, projectId } = await seedProject(baseURL, 'Tier 31 analytics');
    await seedCityCapability(api, headers, projectId, 'City namer');
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/app/admin/analytics');
    const consumer = page.getByRole('button', { name: new RegExp(`^${admin.userId.slice(0, 12)}`) });
    await expect(consumer).toContainText(/[1-9]\d* runs over 1 days/);
    await expect(consumer).toContainText(/[1-9][\d,]* tokens/);

    await consumer.click();
    await expect(consumer).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText(`Daily activity for ${admin.userId} over the last 30 days.`)).toBeVisible();
    const today = new Date().toISOString().slice(0, 10);
    await expect(page.getByRole('row').filter({ hasText: today }).getByRole('cell').nth(1)).toHaveText(/^[1-9]\d*$/);
    await expectNoWcagViolations(page, 'the analytics page with a member selected');

    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(page.getByText('Selected user usage')).toBeHidden();
  });

  test('a reviewer rejects a proposal with a reason, and a failed action is shown only on its proposal', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Proposals Org ${stamp}`, adminEmail: `proposals-${stamp}@promptsheon.test` });
    const api = await request.newContext({ baseURL });
    const headers = { Authorization: `Bearer ${admin.apiKey}` };
    const shorterOutcome = `Shorter answers ${stamp}`;
    const fewerOutcome = `Fewer refusals ${stamp}`;
    await postJson(api, headers, '/api/mutation-proposals', proposal(shorterOutcome, 'low'));
    await postJson(api, headers, '/api/mutation-proposals', proposal(fewerOutcome, 'high'));
    await api.dispose();

    await clearClientState(page);
    await seedSession(page, admin);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/app/mutation-proposals');
    await expect(page.getByRole('heading', { level: 1, name: 'Mutation proposals' })).toBeVisible();
    await expect(page.getByText(/^\d+ proposals in this organisation$/)).toBeVisible();
    const shorter = page.getByRole('article').filter({ has: page.getByRole('heading', { name: shorterOutcome }) });
    const fewer = page.getByRole('article').filter({ has: page.getByRole('heading', { name: fewerOutcome }) });
    await expect(shorter).toContainText(`Rationale for ${shorterOutcome.toLowerCase()}`);
    await expect(shorter).toContainText('low risk');
    await expect(shorter).toContainText('proposed');
    await expect(shorter).toContainText('Confidence 75%');
    await expect(shorter).toContainText('Candidate not materialised');
    await expect(shorter).toContainText('This proposal cannot be approved until its immutable candidate is materialised.');
    await expect(shorter.getByRole('button', { name: 'Validate candidate' })).toBeDisabled();
    await expect(fewer).toContainText('high risk');
    await expectNoWcagViolations(page, 'the mutation proposals page');

    // A decision needs a reason; the refusal is shown on that proposal only.
    await shorter.getByRole('button', { name: 'Reject' }).click();
    await expect(shorter.getByRole('alert')).toHaveText('Add a decision reason before continuing.');
    await expect(fewer.getByRole('alert')).toHaveCount(0);

    await shorter.getByRole('textbox', { name: /^Decision reason for/ }).fill('The source already answers in one word.');
    await shorter.getByRole('button', { name: 'Reject' }).click();
    await expect(shorter).toContainText('rejected');
    await expect(shorter).toContainText('Decision: The source already answers in one word.');
    await expect(shorter.getByRole('button', { name: 'Reject' })).toHaveCount(0);
    await expect(shorter.getByRole('alert')).toHaveCount(0);
    // The other proposal still waits for review.
    await expect(fewer.getByRole('button', { name: 'Reject' })).toBeEnabled();
    await expectNoWcagViolations(page, 'the mutation proposals page after a rejection');
  });
});
