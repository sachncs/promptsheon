import { test, type Page } from '@playwright/test';
import { appears, click, fill, sidebar, Walk } from './helpers/walk';
import { member, signIn, walkOrg } from './helpers/org';
import { markEvaluationPassed, operatorKey, releasableCapability, signRelease } from './helpers/release';

// Task 4: release a version with a canary, get a second person's approval and
// promote it. Done when the release is active and its Audit tab shows each
// step. Starts at /app as the admin (the release's maker). Preconditions
// (API): the recorded City namer with a one-case dataset it passes, and the
// two approver members the promotion gate turns out to need.

const SIGNED_AT_LOCAL = '2026-12-14T09:30';

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

test('task 4: release with a canary, approval by a second person, promote', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(4, 'Release with a canary, second-person approval, promote');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  const capability = await releasableCapability(org, 'Capital finder');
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
    const row = page.getByRole('main').getByRole('button').filter({ hasText: /v1/ }).first();
    const rowLink = page.getByRole('main').getByRole('link').filter({ hasText: /v1/ }).first();
    if (await appears(rowLink, 3_000)) await click(walk, rowLink, 'the new release');
    else await click(walk, row, 'the new release');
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
    const checks = await mainText(page);
    const gateText = /Promotion checks.*?(Distinct approvals \S+).*?(Passing evaluation \S+).*?(Operator signature \S+)/.exec(checks);
    walk.note(`promotion checks after review: ${gateText ? gateText.slice(1).join(' · ') : checks.slice(0, 300)}`);
    if (/0\/2/.test(checks)) {
      await walk.finding(page, {
        severity: 'major', kind: 'misleading', where: '/app/releases/:id, Promotion checks',
        what: 'Promotion needs two distinct approvers other than the maker, a passing evaluation of every dataset of the capability, and an operator Ed25519 signature; none of this is said before the release is created, and the evaluation can only be started from a page the release does not link to.',
        why: 'A person expecting "get a second person\'s approval" discovers three gates, one at a time, after creating the release.',
        direction: 'Show the gates and how to satisfy each, with a button per gate, on the release page.',
      });
    }

    // Passing evaluation: the release page offers no way to start one.
    const evaluateHere = await page.getByRole('main').getByRole('button', { name: /evaluat/i }).count();
    if (evaluateHere === 0) walk.note('the release page has no "Evaluate" action; the evaluation is started from /app/capabilities/:id/eval, reached only by URL');
    walk.step('type /app/capabilities/:id/eval');
    await page.goto(`/app/capabilities/${capability.capabilityId}/eval`);
    await page.getByRole('button', { name: 'Evaluate release' }).waitFor();
    walk.step('choose Release: v1 · prod');
    const releaseSelect = page.getByRole('main').getByRole('combobox').first();
    await releaseSelect.click();
    await page.getByRole('option', { name: /prod/ }).first().click();
    await click(walk, page.getByRole('button', { name: 'Evaluate release' }), 'Evaluate release');
    await walk.readToasts(page);
    const passedRow = page.getByRole('main').getByRole('row').filter({ hasText: /passed/ });
    const evaluated = await appears(passedRow, 60_000);
    walk.note(`release evaluation ${evaluated ? 'passed' : 'did not pass within a minute'}: ${(await mainText(page)).slice(-300)}`);
    if (!evaluated) {
      const failedRun = page.getByRole('main').getByRole('row').filter({ hasText: /failed/ }).first();
      let detail = '';
      if (await appears(failedRun, 5_000)) {
        await click(walk, failedRun, 'the failed evaluation run');
        await page.waitForURL(/\/app\/eval\/[^/]+$/);
        await page.getByRole('row').nth(1).waitFor().catch(() => undefined);
        detail = (await page.getByRole('row').nth(1).innerText().catch(() => '')).replace(/\s+/g, ' ');
        walk.note(`failed evaluation case: ${detail}`);
      }
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/capabilities/:id/eval, Evaluate release; /app/eval/:runId',
        what: `The release evaluation fails the dataset's one case although the agent answers "Paris" and the case expects the JSON string "Paris" (${detail || 'see the run'}). The deterministic scorer compares the JSON of the expected value with the plain-text answer, so a plain-text answer can never match; and an expected value that is not JSON is refused as "not valid JSON". The "Passing evaluation" promotion check can therefore not be met for an agent that answers in text.`,
        why: 'No release of such an agent can ever be promoted; the person has no way around it in the console.',
        direction: 'Compare like with like (decode JSON strings, or compare text to text) and show the comparison on the failing case.',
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
    const keys = await (await org.api.get(`/api/orgs/${org.admin.orgId}/signing-keys`, { headers: org.headers })).json() as { items?: Array<{ id: string; label: string }> } | Array<{ id: string; label: string }>;
    const keyId = (Array.isArray(keys) ? keys : keys.items ?? []).find((item) => item.label === keyLabel)?.id ?? '';
    if (!keyRow.includes(keyId.slice(0, 8))) walk.viaApi('read the signing key id through the API: the keys table does not show it in full');

    walk.step('back to the release');
    await page.goto(`/app/releases/${releaseId}`);
    await click(walk, page.getByRole('button', { name: 'Sign release' }), 'Sign release');
    const signDialog = page.getByRole('dialog');
    await signDialog.waitFor();
    const dialogText = (await signDialog.innerText()).replace(/\s+/g, ' ');
    if (!/\\x1f|1f|sha-?256|message to sign|manifest hash/i.test(dialogText)) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/releases/:id, Sign release dialog',
        what: 'The dialog asks for a "base64 signature" of "the release message" but never shows that message, the manifest hash it covers, or the exact timestamp (the Signed at field shows minutes; the value signed carries seconds and milliseconds). The message (SHA-256 of release id, manifest hash and timestamp joined by U+001F) is found only in the server source.',
        why: 'An operator cannot produce a signature the server will accept, so no release can be promoted without reading code.',
        direction: 'Show the exact bytes or hash to sign, with a copy button and a one-line CLI example.',
      });
    }
    await walk.scan(page, 'sign release dialog');
    await fill(walk, signDialog.getByLabel('Registered key ID'), keyId, 'Registered key ID');
    await fill(walk, signDialog.getByLabel('Signed at'), SIGNED_AT_LOCAL, 'Signed at');
    const timestamp = new Date(SIGNED_AT_LOCAL).toISOString();
    walk.viaApi('signature made outside the console with the operator key (as an external signing tool would)');
    await fill(walk, signDialog.getByLabel('Base64 signature'), signRelease(key, releaseId, capability.manifestHash, timestamp), 'Base64 signature');
    await click(walk, signDialog.getByRole('button', { name: 'Verify and sign' }), 'Verify and sign');
    const signedToast = await appears(page.getByRole('region', { name: /Notifications/ }).getByText('Release signed'), 10_000);
    walk.note(`signature ${signedToast ? 'accepted' : 'not accepted'}; toasts: ${(await walk.readToasts(page)).join(' | ')}`);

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
    const releaseLink = page.getByRole('main').getByRole('link').filter({ hasText: /v1/ }).first();
    if (await appears(releaseLink, 3_000)) await click(walk, releaseLink, 'the release');
    else await click(walk, page.getByRole('main').getByRole('button').filter({ hasText: /v1/ }).first(), 'the release');
    await page.waitForURL(/\/app\/releases\/[0-9a-f-]{36}$/);
    await page.getByText('Promotion checks').waitFor();
    const status = (await mainText(page));
    walk.note(`release after two approvals: ${/Promotion checks.{0,200}/.exec(status)?.[0] ?? status.slice(0, 300)}`);
    const startCanary = page.getByRole('button', { name: 'Start canary' });
    if (!(await appears(startCanary, 5_000))) {
      const approveButton = page.getByRole('button', { name: /approve/i });
      await walk.finding(page, {
        severity: 'blocker', kind: 'dead-end', where: '/app/releases/:id after both approvals',
        what: `The release stays "In review" with promotion checks "${/Distinct approvals.{0,120}/.exec(status)?.[0] ?? '?'}", and offers no step forward: there is no "Approve"/"Mark approved" action and no "Start canary"; the actions shown are: ${(await page.getByRole('main').getByRole('button').allInnerTexts()).join(', ')}. Votes do not move the release to Approved by themselves, and the only review action, "Open approvals", leads back to the vote page.`,
        why: 'The maker cannot move the release on.', direction: 'Advance the release when its gates are met, or offer the next step.',
      });
      if (await approveButton.count()) walk.note('an approve action exists on the release page');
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
