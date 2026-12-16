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
    const nav = page.getByRole('complementary', { name: 'Application navigation' });
    const notice = page.getByRole('region', { name: /alerts? firing/ });
    const alertsLink = nav.getByRole('link', { name: /^Alerts/ });
    const noticeShown = await appears(notice, 10_000);
    const navCount = (await alertsLink.count()) > 0 ? (await alertsLink.first().innerText()).replace(/\s+/g, ' ') : '';
    walk.note(`control plane: ${noticeShown ? `"${(await notice.innerText()).replace(/\s+/g, ' ').slice(0, 300)}"` : 'no firing-alerts notice'}; sidebar Alerts entry: ${navCount || 'none'}`);
    if (firing && !noticeShown && (await alertsLink.count()) === 0) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'missing-affordance', where: '/app (control plane) and the sidebar',
        what: 'A spend alert is firing, but nothing in the console shows it: the control plane does not mention alerts, no sidebar entry leads to /app/alerts/active, and no badge or toast appears.',
        why: 'An alert nobody can see does not alert anyone; the admin cannot start from it.',
        direction: 'Add Alerts to the navigation with a firing count, and surface firing alerts on the control plane.',
      });
      walk.fail('the firing alert is shown nowhere in the console');
    }
    await walk.scan(page, 'control plane with a firing alert');

    // Start from the alert: its own links lead to what fired it.
    if (noticeShown) {
      await click(walk, notice.getByRole('link', { name: 'View alerts' }), 'View alerts (control plane notice)');
    } else {
      await sidebar(page, walk, 'Overview', 'Alerts');
    }
    await page.waitForURL((url) => url.pathname === '/app/alerts/active');
    await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
    await page.waitForTimeout(1_500);
    const alertsPage = await mainText(page);
    walk.note(`active alerts page: ${alertsPage.slice(0, 500)}`);
    const alertLinkTexts = (await page.getByRole('main').getByRole('listitem').getByRole('link').allInnerTexts().catch(() => [] as string[]));
    walk.note(`links on the spend alert: ${alertLinkTexts.join(', ') || 'none'}`);
    await walk.scan(page, 'active alerts');
    const costLink = page.getByRole('main').getByRole('link', { name: 'Cost & analytics' }).first();
    if (firing && !(await appears(costLink, 3_000)) && (await page.getByRole('main').getByRole('link', { name: /Traces/ }).count()) === 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'dead-end', where: '/app/alerts/active',
        what: 'The page promises "root-cause from the linked run or audit row", but a firing spend alert links to nothing: no run, trace, capability or cost view, only its message.',
        why: 'From the alert a person cannot get to what spent the money.',
        direction: 'Link a spend alert to the costliest runs in its window.',
      });
    } else if (firing && !alertLinkTexts.some((text) => /run [0-9a-f]{6}|manifest:|trace [0-9a-f]/i.test(text))) {
      walk.note('the spend alert links to the Traces list and Cost & analytics, not to the runs that spent the money in its window');
    }

    // The cost spike: the alert's Cost & analytics link.
    if (await appears(costLink, 3_000)) await click(walk, costLink, 'Cost & analytics (alert link)');
    else await sidebar(page, walk, 'Settings', 'Cost & analytics');
    await page.waitForURL((url) => url.pathname === '/app/admin/cost');
    await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
    await page.waitForTimeout(3_000);
    const costPage = await mainText(page);
    walk.note(`Cost & analytics: ${costPage.slice(0, 400)}`);
    if (/organization not found|Unable to load/i.test(costPage)) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/admin/cost',
        what: `Cost & analytics shows "${/Unable to load[^.]*?(?=Try again)/.exec(costPage)?.[0]?.trim() ?? 'an error'}" with a "Try again" that fails the same way.`,
        why: 'The one page for spotting a cost spike never loads.',
        direction: 'Query cost by the session\'s organisation id.',
      });
      walk.fail('Cost & analytics does not load');
    } else if (firing && /No rollups yet|TOTAL COST \$0\.0000/i.test(costPage)) {
      const alertSpend = /\$(\d+\.\d+) of model spend/.exec(alertsPage)?.[1] ?? '?';
      await walk.finding(page, {
        severity: 'major', kind: 'misleading', where: '/app/admin/cost',
        what: `Cost & analytics loads, but says "No rollups yet" and a total cost of $0.0000 over 30 days, while the alert it was opened from reports $${alertSpend} of model spend in the last hour. Its empty state says to "Ingest via POST /api/analytics/rollups to populate": no run ever feeds the page.`,
        why: 'The page linked from a spend alert says nothing was spent, so a person following the alert is told there is no spike.',
        direction: 'Roll up each run\'s cost into the page as runs finish (or compute it from the runs), and drop the ingest instruction.',
      });
    }
    await walk.scan(page, 'cost and analytics');
    await sidebar(page, walk, 'Settings', 'Spend budgets');
    await walk.scan(page, 'spend budgets');
    walk.note(`Spend budgets: ${(await mainText(page)).slice(0, 240)}`);

    // The runs: the alert's other link, Traces.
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
    await page.waitForTimeout(500);
    const clipboardErrors = walk.consoleErrorsMatching(/Clipboard/);
    if (clipboardErrors.length > 0) {
      await walk.finding(page, {
        severity: 'minor', kind: 'error', where: '/app/traces, Recent runs (run link with a Copy hash button inside)',
        what: `Clicking a run in Recent runs (the middle of its row) both opened the trace and pressed the "Copy hash" button nested inside the run's link; the copy failed and the page threw an uncaught error ("${clipboardErrors[0]?.slice(0, 140) ?? ''}") with no message to the person.`,
        why: 'A click meant to open a run silently also tries to overwrite the clipboard; when copying is not allowed nothing says so. A button inside a link is also two nested controls for keyboard and screen-reader users (the pattern fixed on release cards).',
        direction: 'Move the copy button out of the run link (as on release cards) and report a failed copy instead of throwing.',
      });
    }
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

  } finally {
    await org.api.dispose();
    walk.save();
  }
});
