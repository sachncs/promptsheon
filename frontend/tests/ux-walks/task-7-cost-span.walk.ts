import { expect, test, type Page } from '@playwright/test';
import { appears, click, sidebar, Walk } from './helpers/walk';
import { cityCapability, signIn, walkOrg } from './helpers/org';

// Task 7: from a cost alert or a cost spike, find the expensive trace span.
// Done when the span is identified. Starts at /app as the admin, with a spend
// alert already firing. Preconditions (API): a spend-burn alert rule with a
// low threshold (as an admin would have set), and recorded runs to spend on:
// the City namer runs here, plus task 2's four-node Support triage preview
// when it ran.

const ALERT_WAIT_MS = 90_000;

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

test('task 7: from a cost alert or spike, find the expensive span', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  test.setTimeout(400_000);
  const walk = new Walk(7, 'From a cost alert or spike, find the expensive span');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  await cityCapability(org, 'City namer (spend)');
  const rule = await org.api.post('/api/alert-rules', { headers: org.headers, data: { name: 'Model spend', type: 'spend-burn', severity: 'warning', threshold: 0.00001, duration: 0, window: 3_600 } });
  expect(rule.ok(), await rule.text()).toBeTruthy();
  walk.viaApi('precondition: a spend-burn alert rule (threshold $0.00001 per hour) and a recorded City namer run');
  let firing = false;
  for (let waited = 0; waited < ALERT_WAIT_MS && !firing; waited += 5_000) {
    const alerts = await (await org.api.get('/api/alerts', { headers: org.headers })).json() as { items?: Array<{ status: string }> } | Array<{ status: string }>;
    firing = (Array.isArray(alerts) ? alerts : alerts.items ?? []).length > 0;
    if (!firing) await page.waitForTimeout(5_000);
  }
  walk.note(`spend alert ${firing ? 'is firing' : 'had not fired after 90 s'} when the walk starts`);
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');
    await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
    const dashboard = await mainText(page);
    const nav = page.getByRole('complementary', { name: 'Application navigation' });
    for (const group of ['Overview', 'Repositories', 'Build', 'Release', 'Observability', 'Quality', 'Settings']) {
      const button = nav.getByRole('button', { name: group, exact: true });
      if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
    }
    const alertLinks = await nav.getByRole('link', { name: /alert/i }).count();
    if (firing && !/alert/i.test(dashboard) && alertLinks === 0) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'missing-affordance', where: '/app (control plane) and the sidebar',
        what: 'A spend alert is firing, but nothing in the console shows it: the control plane does not mention alerts, no sidebar entry leads to /app/alerts/active or /app/alerts/rules, and no badge or toast appears.',
        why: 'An alert nobody can see does not alert anyone; the admin cannot start from it.',
        direction: 'Add Alerts to the navigation with a firing count, and surface firing alerts on the control plane.',
      });
    }

    // The cost spike: Settings > Cost & analytics.
    await sidebar(page, walk, 'Settings', 'Cost & analytics');
    await page.waitForTimeout(3_000);
    const costPage = await mainText(page);
    walk.note(`Cost & analytics: ${costPage.slice(0, 300)}`);
    if (/organization not found|Unable to load/i.test(costPage)) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/admin/cost',
        what: `Cost & analytics shows "${/Unable to load[^.]*?(?=Try again)/.exec(costPage)?.[0]?.trim() ?? 'an error'}" with a "Try again" that fails the same way. The page asks GET /api/analytics/cost with organizationId set to the first workspace's id, which the server answers 404.`,
        why: 'The one page for spotting a cost spike never loads, for any organisation.',
        direction: 'Query cost by the session\'s organisation id.',
      });
    }
    await walk.scan(page, 'cost and analytics');
    await sidebar(page, walk, 'Settings', 'Spend budgets');
    await walk.scan(page, 'spend budgets');
    walk.note(`Spend budgets: ${(await mainText(page)).slice(0, 240)}`);
    walk.fail('neither the alert nor the cost page can be started from in the console');

    // What is left: Observability > Traces.
    await sidebar(page, walk, 'Observability', 'Traces');
    await page.getByText('Recent runs').waitFor();
    await walk.scan(page, 'traces');
    const runs = page.getByRole('main').getByRole('link', { name: /^manifest:/ });
    const labels = await runs.allInnerTexts();
    walk.note(`Recent runs (${labels.length}): ${labels.slice(0, 6).map((label) => label.replace(/\s+/g, ' ')).join(' || ')}`);
    if (labels.every((label) => /^manifest:[0-9a-f]{12}/.test(label))) {
      await walk.finding(page, {
        severity: 'minor', kind: 'jargon', where: '/app/traces, Recent runs',
        what: 'Every run is named "manifest:<12 hex>", never by its capability, and the list cannot be sorted or filtered by cost (filters: status and environment only).',
        why: 'To find the expensive run a person reads every row\'s cost and cannot tell which agent it belongs to.',
        direction: 'Name runs by capability and version, and allow sorting by cost.',
      });
    }
    const costs = labels.map((label) => Number(/\$(\d+\.\d+)/.exec(label)?.[1] ?? '0'));
    const top = costs.indexOf(Math.max(...costs));
    walk.note(`most expensive run in the list: ${labels[top]?.replace(/\s+/g, ' ') ?? 'none'}`);
    await click(walk, runs.nth(Math.max(top, 0)), 'the most expensive run');
    await page.waitForURL(/\/app\/traces\/[^/]+$/);
    await page.getByRole('heading', { name: 'Span tree' }).waitFor();
    const spans = await page.getByRole('main').getByRole('listitem').filter({ hasText: /tokens/ }).allInnerTexts();
    walk.note(`span tree: ${spans.map((span) => span.replace(/\s+/g, ' ')).join(' || ')}`);
    const spanCosts = spans.map((span) => /\$(\d+\.\d+)/.exec(span)?.[1] ?? '');
    const spanTokens = spans.map((span) => Number(/(\d[\d,]*) tokens/.exec(span)?.[1]?.replace(/,/g, '') ?? '0'));
    if (spans.length > 1 && new Set(spanCosts).size === 1) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/traces/:id, Span tree',
        what: `All ${spans.length} spans show the same cost ($${spanCosts[0]}) because costs are rounded to four decimals, although their tokens differ (${spanTokens.join(', ')}); spans cannot be sorted, expanded or compared, so the expensive span is found only by reading token counts.`,
        why: 'The question "which step costs the most" has no direct answer on the page meant for it.',
        direction: 'Show span cost with enough precision (or as a share of the run) and mark the costliest span.',
      });
    }
    const maxTokens = Math.max(...spanTokens);
    const expensive = spans[spanTokens.indexOf(maxTokens)]?.replace(/\s+/g, ' ');
    walk.note(`expensive span identified by tokens: ${expensive ?? 'none'}`);
    await walk.scan(page, 'trace detail');

    // The alert itself, reached by URL, to judge what it offers.
    walk.step('type /app/alerts/active');
    await page.goto('/app/alerts/active');
    await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
    await page.waitForTimeout(1_500);
    const alertsPage = await mainText(page);
    walk.note(`active alerts page: ${alertsPage.slice(0, 500)}`);
    const alertLinksOnPage = await page.getByRole('main').getByRole('link').count();
    if (firing && alertLinksOnPage === 0 && /linked run/.test(alertsPage)) {
      await walk.finding(page, {
        severity: 'major', kind: 'dead-end', where: '/app/alerts/active',
        what: 'The page promises "root-cause from the linked run or audit row", but a firing spend alert links to nothing: no run, trace, capability or cost view, only its message.',
        why: 'From the alert a person cannot get to what spent the money.',
        direction: 'Link a spend alert to the costliest runs in its window.',
      });
    }
    await walk.scan(page, 'active alerts');
    if (await appears(page.getByRole('button', { name: /acknowledge/i }), 2_000)) walk.note('the alert offers Acknowledge');
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
