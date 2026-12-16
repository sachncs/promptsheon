import { test, type Page } from '@playwright/test';
import { appears, click, releaseCard, rowReachableByKeyboard, sidebar, Walk } from './helpers/walk';
import { member, signIn, walkOrg } from './helpers/org';
import { addCityVersion, promoteViaApi, releasableCapability } from './helpers/release';

// Task 8: a release regresses; find it in the audit log, roll it back and
// confirm. Done when the rollback is active and audited. Starts at /app as the
// admin. Preconditions (API): "Rollback finder" v1 active in prod, then v2
// promoted over it through every gate (the regression).

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

test('task 8: find a regressed release in the audit log and roll it back', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  test.setTimeout(400_000);
  const walk = new Walk(8, 'Find a regressed release in the audit log, roll it back, confirm');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  const ada = await member(org, 'Ada Approver', 'ada@acme.test', 'approver');
  const ben = await member(org, 'Ben Approver', 'ben@acme.test', 'approver');
  const v1 = await releasableCapability(org, 'Rollback finder');
  const firstRelease = await promoteViaApi(org, [ada, ben], { ...v1, version: 1 });
  const v2 = await addCityVersion(org, v1.capabilityId, 2);
  const regressed = await promoteViaApi(org, [ada, ben], { capabilityId: v1.capabilityId, version: 2, ...v2 });
  walk.viaApi('precondition: "Rollback finder" v1 released to prod and active, then v2 taken through review, evaluation, two approvals, signature, canary and activation (the regression)');
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');
    await sidebar(page, walk, 'Observability', 'Audit log');
    await page.getByText(/entries/).first().waitFor();
    await walk.scan(page, 'audit log');
    const audit = await mainText(page);
    walk.note(`audit log: ${audit.slice(0, 700)}`);
    const releaseRows = page.getByRole('main').getByRole('row').filter({ hasText: /release/i });
    const activation = releaseRows.filter({ hasText: /activ/i }).first();
    if (!(await appears(activation, 5_000))) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/audit',
        what: `No audit row reads as a release activation; the release rows are: ${(await releaseRows.allInnerTexts()).slice(0, 4).map((row) => row.replace(/\s+/g, ' ')).join(' || ') || 'none'}.`,
        why: 'The person cannot find the regressed release from the audit log.', direction: 'Name release transitions plainly in the audit log.',
      });
    }
    const target = (await activation.count()) > 0 ? activation : releaseRows.first();
    const rowText = (await target.innerText()).replace(/\s+/g, ' ');
    walk.note(`audit row for the activation: ${rowText}`);
    if (!/Rollback finder|v2/.test(rowText)) {
      await walk.finding(page, {
        severity: 'major', kind: 'jargon', where: '/app/audit, Action / Resource / Actor columns',
        what: `Audit rows name the release and the actor by UUID and the action by code ("${rowText.slice(0, 140)}"); nothing says which capability or version a row is about.`,
        why: 'Finding "the release that regressed" means opening rows one by one and copying ids into other pages.',
        direction: 'Show capability name, version, environment and the actor\'s name in each row.',
      });
    }
    if (!(await rowReachableByKeyboard(target))) walk.note('audit rows open their drawer on mouse click only');
    await click(walk, target, 'the activation row');
    const drawer = page.getByRole('dialog');
    await drawer.waitFor();
    const drawerText = (await drawer.innerText()).replace(/\s+/g, ' ');
    walk.note(`audit drawer: ${drawerText.slice(0, 500)}`);
    const toRelease = drawer.getByRole('link', { name: /release|open|view/i });
    await walk.scan(page, 'audit drawer');
    if ((await toRelease.count()) === 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'dead-end', where: '/app/audit, entry drawer',
        what: 'The audit entry drawer shows the hash chain and payload but no link to the release it records; its only link, "Run chain verification", opens raw JSON from /api/audit/verify in a new tab.',
        why: 'From the audit log the person cannot get to the release to roll it back; they must search for it again elsewhere.',
        direction: 'Link each entry to its resource (release, capability, run).',
      });
      walk.step('close the drawer');
      await page.keyboard.press('Escape');
      await sidebar(page, walk, 'Release', 'Releases');
      const activeCard = releaseCard(page, 'Rollback finder', /v2 · prod/).filter({ hasText: /active/ }).getByRole('link', { name: 'Rollback finder', exact: true }).first();
      await appears(page.getByRole('main').getByText(/All \([1-9]/), 10_000);
      const listText = await mainText(page);
      walk.note(`releases list: ${listText.slice(0, 500)}`);
      if (await appears(activeCard, 3_000)) await click(walk, activeCard, 'the active v2 release');
      else {
        walk.step('type /app/releases/:id');
        await page.goto(`/app/releases/${regressed}`);
      }
    } else {
      await click(walk, toRelease.first(), 'the release link in the drawer');
    }
    await page.waitForURL(/\/app\/releases\/[0-9a-f-]{36}$/);
    if (!page.url().endsWith(regressed)) walk.note(`opened ${page.url()} rather than the regressed release ${regressed}`);
    await page.getByRole('button', { name: 'Roll back' }).waitFor();
    await walk.scan(page, 'active release');
    await click(walk, page.getByRole('button', { name: 'Roll back' }), 'Roll back');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    walk.note(`rollback dialog: ${(await dialog.innerText()).replace(/\s+/g, ' ')}`);
    if (!/v1|Rollback finder|replace|restor/i.test(await dialog.innerText())) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/releases/:id, Roll back dialog',
        what: 'The rollback dialog says it reverts "to the most recent active release in the same environment" without naming that release (version, when it was active), and asks for no reason.',
        why: 'The person confirms a production change without seeing what will serve traffic next, and the audit trail records no why.',
        direction: 'Name the release that will become active and ask for a reason.',
      });
    }
    await walk.scan(page, 'rollback dialog');
    // The dialog asks for a reason, which the rollback's audit entry keeps.
    const reason = dialog.getByLabel('Reason');
    if (await appears(reason, 2_000)) await reason.fill('The new version regressed in production.');
    await click(walk, dialog.getByRole('button', { name: 'Roll back' }), 'confirm Roll back');
    await appears(page.getByRole('region', { name: /Notifications/ }).getByText(/Rolled back|Rollback failed/), 10_000);
    const toasts = await walk.readToasts(page);
    walk.note(`rollback toasts: ${toasts.join(' | ')}`);
    await page.waitForTimeout(1_500);
    const after = await mainText(page);
    const rolledBack = /rolled[_ ]back/i.test(after);
    walk.note(`release after rollback: ${rolledBack ? 'rolled back' : after.slice(0, 200)}`);
    if (!rolledBack) walk.fail('rollback did not complete');

    // Which release is active now?
    const firstNow = await (await org.api.get(`/api/releases/${firstRelease}`, { headers: org.headers })).json() as { status: string };
    walk.note(`v1 release status after the rollback (read through the API to check the console): ${firstNow.status}`);
    if (!/prior|v1|restored|reactivat/i.test(after)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/releases/:id after Roll back',
        what: `After the rollback the page shows this release as rolled back but not which release now serves prod (v1 is "${firstNow.status}"), nor links to it.`,
        why: 'The person cannot confirm from here that the good version is live again.',
        direction: 'Say and link which release became active.',
      });
    }
    await click(walk, page.getByRole('tab', { name: 'Audit' }), 'Audit tab');
    await page.waitForTimeout(1_000);
    const tab = (await page.getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
    walk.note(`release audit tab: ${tab.slice(0, 600)}`);
    let auditedHere = /roll/i.test(tab);
    if (!auditedHere) {
      walk.step('reload the release page');
      await page.reload();
      await click(walk, page.getByRole('tab', { name: 'Audit' }), 'Audit tab');
      await page.waitForTimeout(1_500);
      auditedHere = /roll/i.test(await page.getByRole('tabpanel').innerText());
      if (auditedHere) {
        await walk.finding(page, {
          severity: 'minor', kind: 'misleading', where: '/app/releases/:id, Audit tab after Roll back',
          what: 'Right after the rollback the release\'s Audit tab still ends at release.active; the release.rollback entry appears only after reloading the page.',
          why: 'The person checking that the rollback was audited is told, in effect, that it was not.',
          direction: 'Refresh the release\'s audit entries when a transition or rollback succeeds.',
        });
      }
    }
    await walk.scan(page, 'release audit tab after rollback');
    await sidebar(page, walk, 'Observability', 'Audit log');
    await page.getByText(/entries/).first().waitFor();
    const rollbackRow = page.getByRole('main').getByRole('row').filter({ hasText: /roll/i });
    const auditedInLog = await appears(rollbackRow, 5_000);
    walk.note(`rollback audited: release tab ${auditedHere ? 'yes' : 'no'}, audit log ${auditedInLog ? `yes (${(await rollbackRow.first().innerText()).replace(/\s+/g, ' ')})` : 'no'}`);
    if (!auditedHere || !auditedInLog) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: auditedHere ? '/app/audit' : '/app/releases/:id, Audit tab',
        what: 'The rollback is not visible in the audit trail where the person looks for it.',
        why: 'A rollback must be auditable.', direction: 'Record and show rollbacks in both places.',
      });
      walk.fail('rollback not audited');
    }
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
