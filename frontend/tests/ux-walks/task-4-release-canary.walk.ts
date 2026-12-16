import { test, type Page } from '@playwright/test';
import { sign } from 'node:crypto';
import { appears, click, fill, releaseCard, sidebar, Walk } from './helpers/walk';
import { member, signIn, walkOrg } from './helpers/org';
import { markEvaluationPassed, operatorKey, releasableCapability } from './helpers/release';

// Task 4: release a version with a canary, get a second person's approval and
// promote it. Done when the release is active and its Audit tab shows each
// step. Starts at /app as the admin (the release's maker). Preconditions
// (API): the recorded City namer with a one-case dataset it passes, and the
// two approver members the promotion gate turns out to need.

const CAPABILITY = 'Capital finder';

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

test('task 4: release with a canary, approval by a second person, promote', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(4, 'Release with a canary, second-person approval, promote');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  await releasableCapability(org, CAPABILITY);
  walk.viaApi('precondition: Capital finder (the recorded city agent), v1, with dataset "smoke" holding one case it passes');
  const ada = await member(org, 'Ada Approver', 'ada@acme.test', 'approver');
  const ben = await member(org, 'Ben Approver', 'ben@acme.test', 'approver');
  walk.viaApi('precondition: two members with the approver role (Ada, Ben)');
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');
    await sidebar(page, walk, 'Release', 'Releases');
    await page.getByRole('heading', { level: 1, name: 'Releases' }).waitFor();
    await walk.scan(page, 'releases (list)');

    // Create the release with a canary.
    await click(walk, page.getByRole('main').getByRole('button', { name: 'New release' }), 'New release');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    walk.step('choose Capability: Capital finder');
    await dialog.getByRole('combobox', { name: /^Capability/ }).click();
    await page.getByRole('option', { name: 'Capital finder' }).first().click();
    walk.step('choose Version: v1');
    await dialog.getByRole('combobox', { name: /^Version/ }).click();
    await page.getByRole('option', { name: 'v1' }).first().click();
    walk.step('choose Environment: Production');
    await dialog.getByRole('combobox', { name: /^Environment/ }).click();
    await page.getByRole('option', { name: 'Production' }).click();
    await fill(walk, dialog.getByRole('spinbutton', { name: /^Canary percent/ }), '10', 'Canary percent');
    await walk.scan(page, 'new release dialog');
    await click(walk, dialog.getByRole('button', { name: /create|save|draft/i }).last(), 'create the release');
    await dialog.waitFor({ state: 'hidden' });
    await walk.readToasts(page);
    await click(walk, releaseCard(page, CAPABILITY, /v1 · prod/).getByRole('link', { name: CAPABILITY, exact: true }).first(), 'the new release card');
    await page.waitForURL(/\/app\/releases\/[0-9a-f-]{36}$/);
    const releaseId = new URL(page.url()).pathname.split('/').pop() ?? '';
    const title = (await page.getByRole('heading', { level: 1 }).textContent()) ?? '';
    if (/[0-9a-f]{8}-[0-9a-f]{4}/.test(title)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'jargon', where: '/app/releases/:id, page title',
        what: `The release page is titled with the capability's UUID ("${title}") instead of its name.`,
        why: 'A reviewer cannot tell what is being released from the title.',
        direction: 'Title the release with the capability name and version.',
      });
    }
    await walk.scan(page, 'release (draft)');
    await click(walk, page.getByRole('button', { name: 'Send to review' }), 'Send to review');
    await page.getByRole('link', { name: 'Open approvals' }).or(page.getByRole('button', { name: 'Open approvals' })).first().waitFor();
    await page.getByRole('list', { name: 'Promotion checks' }).waitFor();
    const checks = (await page.getByRole('list', { name: 'Promotion checks' }).innerText()).replace(/\s+/g, ' ');
    const waitingFor = (await page.getByText(/^(Waiting for:|Every promotion check is met)/).first().innerText().catch(() => '')).trim();
    walk.note(`promotion checks after review: ${checks}; ${waitingFor}`);

    // Passing evaluation: is there a way to it from the release?
    const evaluateHere = page.getByRole('main').getByRole('button', { name: /evaluat/i }).or(page.getByRole('main').getByRole('link', { name: /evaluat/i }));
    const capabilityLink = page.getByRole('main').getByRole('link', { name: CAPABILITY, exact: true });
    if ((await evaluateHere.count()) === 0 && /Passing evaluation/.test(checks)) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/releases/:id, Promotion checks',
        what: `The release lists "Passing evaluation: required" among its checks, but offers no Evaluate action and no link to the capability's Evaluations page; the title is the capability's UUID and ${(await capabilityLink.count()) > 0 ? 'the capability name is linked' : 'nothing on the page links to the capability'}. The evaluation is found through Quality › Eval runs › New eval run instead.`,
        why: 'The maker sees which check is unmet but not where to meet it.',
        direction: 'Put "Evaluate" (or a link to the capability\'s Evaluations page) next to the unmet check.',
      });
    }
    await sidebar(page, walk, 'Quality', 'Eval runs');
    await click(walk, page.getByRole('main').getByRole('button', { name: /^(New eval run|Start an eval run)$/ }).first(), 'New eval run');
    const runDialog = page.getByRole('dialog', { name: 'New eval run' });
    await runDialog.waitFor();
    walk.step(`choose Capability: ${CAPABILITY}`);
    await runDialog.getByRole('combobox').click();
    await page.getByRole('option', { name: CAPABILITY, exact: true }).click();
    await click(walk, runDialog.getByRole('button', { name: 'Continue' }), 'Continue');
    await page.getByRole('button', { name: 'Evaluate release' }).waitFor();
    walk.step('choose Release: v1 · prod');
    await page.getByRole('main').getByRole('combobox').first().click();
    await page.getByRole('option', { name: /prod/ }).first().click();
    await click(walk, page.getByRole('button', { name: 'Evaluate release' }), 'Evaluate release');
    await walk.readToasts(page);
    const passedRow = page.getByRole('main').getByRole('row').filter({ hasText: /passed/ });
    const failedRow = page.getByRole('main').getByRole('row').filter({ hasText: /failed/ });
    await appears(passedRow.or(failedRow), 60_000);
    const evaluated = (await passedRow.count()) > 0 && (await failedRow.count()) === 0;
    walk.note(`release evaluation ${evaluated ? 'passed' : 'did not pass within a minute'}: ${(await page.getByRole('main').getByRole('row').allInnerTexts()).slice(1).map((row) => row.replace(/\s+/g, ' ')).join(' || ')}`);
    if (!evaluated) {
      let detail = '';
      if (await appears(failedRow, 5_000)) {
        await click(walk, failedRow.first(), 'the failed evaluation run');
        await page.waitForURL(/\/app\/eval\/[^/]+$/);
        await page.getByRole('row').nth(1).waitFor().catch(() => undefined);
        detail = (await page.getByRole('row').nth(1).innerText().catch(() => '')).replace(/\s+/g, ' ');
        walk.note(`failed evaluation case: ${detail}`);
      }
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/capabilities/:id/eval, Evaluate release; /app/eval/:runId',
        what: `The release evaluation does not pass the dataset's one case although the agent answers "Paris" and the case expects "Paris" (${detail || 'see the run'}).`,
        why: 'The "Passing evaluation" promotion check cannot be met; the release can never be promoted.',
        direction: 'Compare like with like and show the comparison on the failing case.',
      });
      walk.fail('release evaluation gate cannot pass');
      walk.viaApi(`recorded this release's evaluation as passed directly in the e2e database (${markEvaluationPassed(releaseId)} run) to walk the rest of the release`);
    }

    // Operator signature: register a key, then sign.
    const key = operatorKey();
    await sidebar(page, walk, 'Settings', 'Signing keys');
    await page.getByLabel('Label').waitFor();
    await walk.scan(page, 'signing keys (empty)');
    const keyLabel = `release-signer-${Date.now().toString(36)}`;
    await fill(walk, page.getByLabel('Label'), keyLabel, 'key Label');
    await fill(walk, page.getByLabel('Public key (PEM)'), key.publicKeyPem, 'Public key (PEM)');
    await click(walk, page.getByRole('button', { name: /upload|add/i }).last(), 'upload key');
    await appears(page.getByRole('cell', { name: keyLabel }), 10_000);
    const keyRow = (await page.getByRole('row').filter({ hasText: keyLabel }).first().innerText()).replace(/\s+/g, ' ');
    walk.note(`signing key row: ${keyRow}`);

    await sidebar(page, walk, 'Release', 'Releases');
    await click(walk, releaseCard(page, CAPABILITY, /v1 · prod/).getByRole('link', { name: CAPABILITY, exact: true }).first(), 'the release card');
    await page.waitForURL((url) => url.pathname === `/app/releases/${releaseId}`);
    await click(walk, page.getByRole('button', { name: 'Sign release' }), 'Sign release');
    const signDialog = page.getByRole('dialog', { name: 'Sign release' });
    await signDialog.waitFor();
    const digestBlock = signDialog.locator('div.space-y-1').filter({ hasText: /^Digest to sign/ }).locator('pre');
    const shown = await appears(digestBlock, 10_000);
    const dialogText = (await signDialog.innerText()).replace(/\s+/g, ' ');
    walk.note(`sign dialog: ${dialogText.slice(0, 600)}`);
    if (!shown) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/releases/:id, Sign release dialog',
        what: 'The dialog asks for a base64 signature but does not show the digest to sign.',
        why: 'An operator cannot produce a signature the server will accept without reading code.',
        direction: 'Show the exact bytes or hash to sign, with a copy button and a one-line CLI example.',
      });
      walk.fail('the sign dialog shows nothing to sign');
      return;
    }
    await walk.scan(page, 'sign release dialog');
    const digest = (await digestBlock.innerText()).trim();
    walk.step('copy the digest and sign it with the operator key outside the console');
    walk.viaApi('signature made outside the console with the operator key over the digest the dialog shows (what its Node.js command does)');
    const signature = sign(null, Buffer.from(digest, 'base64'), key.privateKey).toString('base64');
    walk.step(`choose Signing key: ${keyLabel}`);
    await signDialog.getByRole('combobox', { name: 'Signing key' }).click();
    await page.getByRole('option', { name: new RegExp(`^${keyLabel}`) }).click();
    await fill(walk, signDialog.getByLabel('Base64 signature'), signature, 'Base64 signature');
    await click(walk, signDialog.getByRole('button', { name: 'Verify and sign' }), 'Verify and sign');
    const signedToast = await appears(page.getByRole('region', { name: /Notifications/ }).getByText('Release signed'), 10_000);
    walk.note(`signature ${signedToast ? 'accepted' : 'not accepted'}; toasts: ${(await walk.readToasts(page)).join(' | ')}`);
    if (!signedToast) walk.fail('the signature made from the shown digest was refused');

    // The approvers.
    for (const approver of [ada, ben]) {
      await signIn(page, approver);
      walk.step(`sign in as ${approver.userName}`);
      await page.goto('/app');
      await sidebar(page, walk, 'Quality', 'Approvals');
      await page.getByRole('heading', { level: 1 }).waitFor();
      if (approver === ada) await walk.scan(page, 'approvals queue (approver)');
      const pending = page.getByRole('main').getByRole('link').filter({ hasText: /v1|review|Capital finder/ }).first();
      const pendingRow = page.getByRole('main').getByRole('row').filter({ hasText: /v1|review/ }).first();
      if (await appears(pending, 5_000)) await click(walk, pending, 'the pending release');
      else if (await appears(pendingRow, 5_000)) await click(walk, pendingRow, 'the pending release row');
      else {
        await walk.finding(page, {
          severity: 'blocker', kind: 'dead-end', where: '/app/approvals',
          what: `${approver.userName} (approver) sees no pending release in the approvals queue: ${(await mainText(page)).slice(0, 200)}`,
          why: 'The reviewer cannot find what to approve.', direction: 'List releases in review in the queue.',
        });
        walk.step('type /app/approvals/:releaseId');
        await page.goto(`/app/approvals/${releaseId}`);
      }
      await page.waitForURL(/\/app\/approvals\/[0-9a-f-]{36}$/);
      await page.getByRole('heading', { name: 'Cast your vote' }).waitFor();
      const approvalPage = await mainText(page);
      if (approver === ada) {
        walk.note(`approval page: ${approvalPage.slice(0, 500)}`);
        if (!/Capital finder|What changed|diff|manifest/i.test(approvalPage)) {
          await walk.finding(page, {
            severity: 'major', kind: 'missing-affordance', where: '/app/approvals/:releaseId',
            what: 'The approval page asks for a vote on "Release v1" but does not name the capability or show what the release changes (no diff, no evaluation result, no link to the release).',
            why: 'The second person is asked to approve something they cannot inspect, which defeats maker-checker.',
            direction: 'Show the capability, the diff against the active release, and the gates\' status beside the vote.',
          });
        }
        if (/created by [0-9a-f]{8}-[0-9a-f]{4}/.test(approvalPage)) {
          await walk.finding(page, {
            severity: 'polish', kind: 'jargon', where: '/app/approvals/:releaseId, subtitle',
            what: `The approval page names the release's maker by user UUID ("${/created by \S+/.exec(approvalPage)?.[0] ?? ''}").`,
            why: 'The approver cannot see who asked for the release without looking the id up.',
            direction: 'Show the maker\'s name.',
          });
        }
        await walk.scan(page, 'approval vote page');
      }
      await click(walk, page.getByRole('button', { name: /^Approve/ }), 'Approve');
      await fill(walk, page.getByRole('textbox').last(), 'Checked the evaluation.', 'vote comment');
      await click(walk, page.getByRole('button', { name: 'Submit vote' }), 'Submit vote');
      await page.waitForTimeout(2_000);
      const votes = await walk.readToasts(page);
      const history = /Vote history (\d+) vote\(s\)/.exec(await mainText(page))?.[1] ?? '?';
      walk.note(`${approver.userName} voted: toast ${votes.join(' | ') || 'none'}; vote history now ${history}; status line: ${/prod · \w+/.exec(await mainText(page))?.[0] ?? '?'}`);
    }

    // Back to the maker to promote.
    await signIn(page, org.admin);
    walk.step('sign in as Dana (maker)');
    await page.goto('/app');
    await sidebar(page, walk, 'Release', 'Releases');
    await click(walk, releaseCard(page, CAPABILITY, /v1 · prod/).getByRole('link', { name: CAPABILITY, exact: true }).first(), 'the release card');
    await page.waitForURL(/\/app\/releases\/[0-9a-f-]{36}$/);
    await page.getByRole('list', { name: 'Promotion checks' }).waitFor();
    await page.getByText(/^(Waiting for:|Every promotion check is met)/).first().waitFor();
    const checksNow = (await page.getByRole('list', { name: 'Promotion checks' }).innerText()).replace(/\s+/g, ' ');
    const verdict = (await page.getByText(/^(Waiting for:|Every promotion check is met)/).first().innerText()).trim();
    walk.note(`release after two approvals: ${checksNow}; ${verdict}`);
    const approveRelease = page.getByRole('button', { name: 'Approve release' });
    const startCanary = page.getByRole('button', { name: 'Start canary' });
    if (await approveRelease.isVisible() && await approveRelease.isEnabled()) {
      await click(walk, approveRelease, 'Approve release');
      await appears(page.getByRole('region', { name: /Notifications/ }).getByText(/Release approved|Approve failed/), 10_000);
      walk.note(`Approve release toasts: ${(await walk.readToasts(page)).join(' | ')}`);
    }
    if (!(await appears(startCanary, 10_000))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'dead-end', where: '/app/releases/:id after both approvals',
        what: `The release stays in review with promotion checks "${checksNow}" (${verdict}) and offers no step forward; the actions shown are: ${(await page.getByRole('main').getByRole('button').allInnerTexts()).join(', ')}.`,
        why: 'The maker cannot move the release on.', direction: 'Advance the release when its gates are met, or offer the next step.',
      });
      walk.fail('release stays in review after approvals');
      const moved = await org.api.post(`/api/releases/${releaseId}/transition`, { headers: org.headers, data: { to: 'approved' } });
      walk.viaApi(`moved the release to approved through the API (${moved.status()} ${(await moved.text()).slice(0, 200)})`);
      await page.reload();
    }
    if (await appears(startCanary, 5_000)) {
      await click(walk, startCanary, 'Start canary');
      await walk.readToasts(page);
    }
    const activate = page.getByRole('button', { name: 'Activate' });
    if (await appears(activate, 10_000)) {
      await walk.scan(page, 'release in canary');
      await click(walk, activate, 'Activate');
      const confirm = page.getByRole('dialog').getByRole('button', { name: /activate|confirm|promote/i });
      if (await appears(confirm, 2_000)) await click(walk, confirm, 'confirm activation');
      await walk.readToasts(page);
    } else {
      walk.fail('no Activate action after canary');
      walk.note(`after Start canary: ${(await mainText(page)).slice(0, 400)}; toasts ${(await walk.readToasts(page)).join(' | ')}`);
    }
    const active = await appears(page.getByRole('main').getByText('active', { exact: true }), 10_000);
    walk.note(`release status: ${active ? 'active' : (await mainText(page)).slice(0, 200)}`);
    if (!active) walk.fail('release did not become active');

    // The audit tab.
    await click(walk, page.getByRole('tab', { name: 'Audit' }), 'Audit tab');
    await page.waitForTimeout(1_500);
    const unreloaded = (await page.getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
    walk.step('reload the release page');
    await page.reload();
    await click(walk, page.getByRole('tab', { name: 'Audit' }), 'Audit tab');
    await page.waitForTimeout(1_500);
    const audit = (await page.getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
    walk.note(`audit tab: ${audit.slice(0, 900)}`);
    if (unreloaded.length < audit.length) walk.note(`before a reload the Audit tab showed fewer entries: ${unreloaded.slice(0, 300)}`);
    walk.note(`the approvers' votes ${/Ada|Ben|vote/i.test(audit) ? 'are' : 'are not'} on the release's Audit tab`);
    const steps = ['review', 'approv', 'sign', 'canary', 'activ'];
    const missing = steps.filter((word) => !new RegExp(word, 'i').test(audit));
    if (missing.length > 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/releases/:id, Audit tab',
        what: `The Audit tab does not show every step: no entry mentions ${missing.join(', ')}.`,
        why: 'An auditor cannot reconstruct who approved, signed and promoted the release from its own page.',
        direction: 'Record and list every gate event (votes, signature, evaluation, canary, activation) on the release audit tab.',
      });
    }
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(audit)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'jargon', where: '/app/releases/:id, Audit tab',
        what: 'Audit entries name the actor by user UUID, not by name or email, and use raw action codes.',
        why: 'An auditor has to look people up elsewhere to know who did what.',
        direction: 'Show the person\'s name and email, and a readable action.',
      });
    }
    await walk.scan(page, 'release audit tab');
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
