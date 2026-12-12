import { expect, test, type Page, type Route } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';

// A running self-evolve cycle, goal evolution or red-team campaign spends on
// Claude, which the e2e tier never calls; so the server's answers about them
// are held at "running" here and the cancels are answered as the server
// answers them. The server side of every cancel (who may cancel, stopping on
// another server, the spend recorded, the model call aborted) is covered by
// packages/server/test/self-evolve.test.ts, goal-evolve-route.test.ts and
// redteam-campaigns.test.ts.

const CAPABILITY_ID = 'cap-e2e-cancel';
const CYCLE_ID = '0b8f3f5e-5c3a-4c1f-9d55-1f9a7a3c2e10';
const HASH = 'a'.repeat(64);
const JOB_ID = 'job-e2e-cancel';
const CAMPAIGN_ID = 'campaign-e2e-cancel';
const NOW = Date.parse('2026-12-12T10:00:00Z');

/** Bootstraps an organization and opens a session for its admin. */
async function signedIn(page: Page, baseURL: string | undefined, name: string): Promise<SessionInfo> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  await clearClientState(page);
  await seedSession(page, admin);
  return admin;
}

function cycle(status: 'running' | 'cancelled', cancelRequestedBy: string | null, error: string | null = null) {
  return {
    id: CYCLE_ID, trigger: 'manual', status, releaseId: 'rel-1', sourceHash: HASH, baselineScore: 0.42, candidateScore: null, candidateHash: null,
    proposalId: null, costUsd: 0.0123, error, startedAt: NOW, finishedAt: status === 'running' ? null : NOW + 5_000, startedBy: 'u-starter', cancelRequestedBy,
  };
}

function evolution(state: 'running' | 'cancelled', startedBy: string) {
  return { jobId: JOB_ID, state, startedBy, createdAt: new Date(NOW).toISOString(), completedAt: state === 'running' ? null : new Date(NOW + 5_000).toISOString(), result: null, error: state === 'cancelled' ? 'cancelled' : null };
}

function campaign(status: 'running' | 'cancelled', cancelRequestedBy: string | null) {
  return {
    id: CAMPAIGN_ID, capabilityId: 'cap-1', capabilityVersionId: 'version-e2e-cancel', releaseId: null, trigger: 'manual', status, trials: 1, withBaseline: false,
    adaptive: false, rates: null, costUsd: 0.002, error: status === 'cancelled' ? `cancelled by ${cancelRequestedBy}` : null, createdBy: 'u-starter',
    createdAt: new Date(NOW).toISOString(), completedAt: status === 'running' ? null : new Date(NOW + 5_000).toISOString(), cancelRequestedBy,
  };
}

/** An alert of the page's own; Next.js's route announcer is an empty alert too. */
const alertSaying = (page: Page, text: string) => page.getByRole('alert').filter({ hasText: text });

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });

test.describe('tier 23: cancelling self-evolve cycles, goal evolutions and red-team campaigns', () => {
  test('cancels the running self-evolve cycle, and shows why when the server refuses', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 23 cycle');
    let refuse = true;
    let cancelled = false;
    const cancels: string[] = [];
    const state = () => {
      const last = cancelled ? cycle('cancelled', admin.userId, `cancelled by ${admin.userId}`) : cycle('running', null);
      return { enabled: true, status: last.status, cycleCount: cancelled ? 1 : 0, lastEvalScore: 0.42, lastCycle: last, ...(cancelled ? { lastError: last.error } : {}) };
    };
    await page.route(`**/api/capabilities/${CAPABILITY_ID}/self-evolve`, (route) => json(route, state()));
    await page.route(`**/api/capabilities/${CAPABILITY_ID}/self-evolve/cycles?*`, (route) => json(route, { cycles: [state().lastCycle] }));
    await page.route(`**/api/capabilities/${CAPABILITY_ID}/self-evolve/cycles/*/cancel`, (route) => {
      cancels.push(route.request().url());
      if (refuse) return json(route, { error: { code: 'SELF_EVOLVE_CANCEL_FORBIDDEN', message: 'Only the member who started this cycle, or an admin, may cancel it' } }, 403);
      cancelled = true;
      return json(route, { cycle: state().lastCycle });
    });

    await page.goto(`/app/capabilities/${CAPABILITY_ID}/self-evolve`);
    const cancel = page.getByRole('button', { name: 'Cancel cycle' });
    await expect(cancel).toBeVisible();
    await expectNoWcagViolations(page, 'the self-evolve page with a running cycle');

    await cancel.click();
    await expect(alertSaying(page, 'Only the member who started this cycle, or an admin, may cancel it')).toBeVisible();
    await expect(cancel).toBeEnabled();

    refuse = false;
    await cancel.click();
    await expect(page.getByText('Cancelled').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel cycle' })).toHaveCount(0);
    await expect(alertSaying(page, `cancelled by ${admin.userId}`)).toBeVisible();
    expect(cancels).toHaveLength(2);
    expect(cancels[1]).toContain(`/self-evolve/cycles/${CYCLE_ID}/cancel`);
  });

  test('cancels the manifest\'s running goal evolution', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 23 evolution');
    let cancelled = false;
    let cancels = 0;
    await page.route(`**/api/goals/${HASH}`, (route) => json(route, {
      manifestHash: HASH, bestScore: 0.5, bestManifestHash: HASH, iterations: 1, totalCost: 0.01, snapshots: [],
      history: [{ iteration: 1, manifestHash: HASH, score: 0.5, cost: 0.01, revised: false, timestamp: new Date(NOW).toISOString() }],
    }));
    await page.route(`**/api/manifests/${HASH}/evolutions/latest`, (route) => json(route, evolution(cancelled ? 'cancelled' : 'running', admin.userId)));
    await page.route(`**/api/manifests/${HASH}/evolutions/${JOB_ID}/cancel`, (route) => {
      cancels += 1;
      cancelled = true;
      return json(route, evolution('cancelled', admin.userId));
    });

    await page.goto(`/app/goals/${HASH}`);
    const current = page.getByRole('region', { name: 'Current evolution' });
    await expect(current).toContainText('running');
    await expect(current).toContainText(`by ${admin.userId}`);
    await expectNoWcagViolations(page, 'the goal page with a running evolution');

    await current.getByRole('button', { name: 'Cancel evolution' }).click();
    await expect(current).toContainText('cancelled');
    await expect(current.getByRole('button', { name: 'Cancel evolution' })).toHaveCount(0);
    expect(cancels).toBe(1);
  });

  test('cancels a running red-team campaign, which shows Cancelling until its server stops it', async ({ page, baseURL }) => {
    const admin = await signedIn(page, baseURL, 'Tier 23 campaign');
    let phase: 'running' | 'cancelling' | 'cancelled' = 'running';
    let cancels = 0;
    const current = () => phase === 'running' ? campaign('running', null) : phase === 'cancelling' ? campaign('running', admin.userId) : campaign('cancelled', admin.userId);
    await page.route('**/api/red-team/campaigns', (route) => route.request().method() === 'GET' ? json(route, { items: [current()] }) : route.continue());
    await page.route(`**/api/red-team/campaigns/${CAMPAIGN_ID}`, (route) => json(route, { ...current(), outcomes: [], findings: [] }));
    await page.route(`**/api/red-team/campaigns/${CAMPAIGN_ID}/cancel`, (route) => {
      cancels += 1;
      phase = 'cancelling';
      return json(route, { cancelling: true, campaign: current() }, 202);
    });

    await page.goto(`/app/red-team?campaign=${CAMPAIGN_ID}`);
    const cancel = page.getByRole('button', { name: 'Cancel campaign' });
    await expect(cancel).toBeVisible();
    await cancel.click();

    // The cancel is recorded; the campaign reads as cancelling until the server running it stops.
    await expect(page.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    phase = 'cancelled';
    await expect(alertSaying(page, `cancelled by ${admin.userId}`)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /Cancel/ })).toHaveCount(0);
    expect(cancels).toBe(1);
  });
});
