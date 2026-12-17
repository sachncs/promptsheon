import { expect, test, type Page } from '@playwright/test';
import { appears, capabilitySection, click, fill, sidebar, Walk } from './helpers/walk';
import { cityCapability, member, signIn, walkOrg, type WalkOrg } from './helpers/org';
import { CITY_QUESTION } from '../e2e/helpers/city-agent';

// Task 3: create a dataset including a sealed held-out case, build an eval
// suite, run it, and find the failing case. Done when the failure is located
// and a non-admin sees a sealed run's per-case detail withheld. Starts at /app
// as the admin. Preconditions (API): the City namer capability, the one agent
// whose model call is recorded, with a dev release to evaluate; and a
// non-admin editor.

const CAPABILITY = 'City namer';
const DATASET = 'capitals';
const SEALED_DATASET = 'capitals-holdout';
const WRONG_CASE = 'France, wrong expectation';

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

async function devRelease(org: WalkOrg, capabilityId: string): Promise<string | null> {
  const versions = await org.api.get('/api/capability-versions', { headers: org.headers, params: { capabilityId } });
  const body = (await versions.json()) as { items?: Array<{ id: string; version: number; manifest: string }> } | Array<{ id: string; version: number; manifest: string }>;
  const list = Array.isArray(body) ? body : body.items ?? [];
  const version = list[0];
  if (!version) return null;
  const response = await org.api.post('/api/releases', {
    headers: org.headers,
    data: { capabilityId, capabilityVersion: version.version, capabilityVersionId: version.id, environment: 'dev', manifest: version.manifest },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return ((await response.json()) as { id: string }).id;
}

/** Opens the registry and the capability, as a person does from anywhere. */
async function openCapability(page: Page, walk: Walk): Promise<void> {
  await sidebar(page, walk, 'Build', 'Registry');
  await click(walk, page.getByRole('link', { name: CAPABILITY, exact: true }).first(), CAPABILITY);
  await page.getByRole('heading', { level: 1, name: CAPABILITY }).waitFor();
}

/** Adds one case to the dataset the page has selected. */
async function addCase(page: Page, walk: Walk, item: { output: string; label: string }): Promise<void> {
  await fill(walk, page.getByLabel('Inputs (JSON object)'), JSON.stringify({ input: CITY_QUESTION }), 'Inputs (JSON object)');
  await fill(walk, page.getByLabel('Expected answer (text or JSON)'), item.output, 'Expected answer');
  await fill(walk, page.getByLabel('Description (optional)'), item.label, 'Description');
  await click(walk, page.getByRole('button', { name: 'Add case' }), 'Add case');
  await appears(page.getByRole('region', { name: /Notifications/ }).getByText('Case added'), 5_000);
}

/** Creates a dataset with the page's form, sealed or not; returns whether the console offered sealing. */
async function createDataset(page: Page, walk: Walk, name: string, sealed: boolean): Promise<boolean> {
  await fill(walk, page.getByLabel('Name', { exact: true }), name, 'dataset Name');
  const seal = page.getByRole('checkbox', { name: /Sealed/ });
  const sealable = (await seal.count()) > 0 && (await seal.isEnabled());
  if (sealed && sealable) {
    walk.step('tick Sealed (admins only)');
    await seal.check();
  }
  await click(walk, page.getByRole('button', { name: 'Create dataset' }), 'Create dataset');
  await page.getByRole('heading', { name: `Add a case to ${name}` }).waitFor({ timeout: 10_000 });
  return sealable;
}

test('task 3: dataset with a sealed case, eval suite, failing case, sealed detail withheld', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(3, 'Dataset with a sealed held-out case, eval suite, failing case');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  const city = await cityCapability(org, CAPABILITY);
  await devRelease(org, city.capabilityId);
  walk.viaApi('precondition: City namer capability (recorded agent), version 1 with one run, and a dev release of it');
  const editor = await member(org, 'Eli Editor', 'eli@acme.test', 'editor');
  walk.viaApi('precondition: Eli Editor, a non-admin member (org role editor)');
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');

    // Look for the capability's datasets the way a person would.
    await openCapability(page, walk);
    if (!(await capabilitySection(page, walk, CAPABILITY, 'Datasets'))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'missing-affordance', where: '/app/capabilities/:id',
        what: 'No link from a capability to its datasets or evaluations; /app/capabilities/:id/datasets and /app/capabilities/:id/eval are not linked from anywhere in the console.',
        why: 'A person cannot create a dataset or evaluate a release without being told the URL.',
        direction: 'Add Datasets and Evaluations to the capability page.',
      });
      walk.fail('datasets and capability evaluations: reachable only by typing their URL');
      return;
    }
    await page.getByRole('heading', { level: 1, name: 'Datasets' }).waitFor();
    await walk.scan(page, 'datasets (empty)');

    // The open dataset and its cases: one the agent passes, one written to fail.
    await createDataset(page, walk, DATASET, false);
    walk.note(`the Inputs field of a new dataset starts as ${await page.getByLabel('Inputs (JSON object)').inputValue()}; the City namer takes {"input": …}, which the page does not say`);
    for (const item of [{ output: 'Paris', label: 'France' }, { output: 'Lyon', label: WRONG_CASE }]) await addCase(page, walk, item);
    const cases = page.getByRole('main').getByRole('row').filter({ hasText: WRONG_CASE });
    if (!(await appears(cases, 5_000))) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/capabilities/:id/datasets, after Add case',
        what: 'Cases added to a dataset are never listed: after two "Case added" toasts the page shows no case, no count and no way to view, edit or delete one.',
        why: 'A person cannot check what they added, fix a typo or see what a dataset holds.',
        direction: 'List the selected dataset\'s cases under it, with edit and delete.',
      });
    } else {
      walk.note(`cases listed: ${(await page.getByRole('main').getByText(/^\d+ cases?$/).first().innerText().catch(() => '?'))}; the case row reads "${(await cases.first().innerText()).replace(/\s+/g, ' ')}"`);
    }
    await walk.scan(page, 'datasets with cases');

    // The sealed, held-out case.
    const sealable = await createDataset(page, walk, SEALED_DATASET, true);
    if (!sealable) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/capabilities/:id/datasets, Create dataset form',
        what: 'The admin\'s dataset form has no sealed or held-out control, so a sealed dataset cannot be made in the console.',
        why: 'An admin cannot keep their own test cases away from the people tuning the agent, which is what sealing is for.',
        direction: 'Offer "Sealed (admins only)" on dataset creation and say what it hides from whom.',
      });
    }
    await addCase(page, walk, { output: 'Paris', label: 'held out: France' });
    const sealedBadge = page.getByRole('main').getByRole('row').filter({ hasText: SEALED_DATASET }).getByText('Sealed', { exact: true });
    walk.note(`sealed dataset ${SEALED_DATASET}: ${(await appears(sealedBadge, 3_000)) ? 'listed with a Sealed badge' : 'listed without a sealed marker'}`);

    // Build an eval suite.
    await sidebar(page, walk, 'Quality', 'Suites');
    await page.getByLabel('Suite name').waitFor();
    await walk.scan(page, 'suites (empty)');
    walk.step(`choose Capability: ${CAPABILITY}`);
    await page.getByRole('combobox', { name: 'Capability' }).click();
    // Options read "<capability> · <project>".
    await page.getByRole('option', { name: new RegExp(`^${CAPABILITY} · `) }).first().click();
    await fill(walk, page.getByLabel('Suite name'), DATASET, 'Suite name');
    await fill(walk, page.getByRole('textbox', { name: 'Regex pattern' }), '^Paris$', 'Regex pattern');
    const suiteForm = await mainText(page);
    if (!/dataset/i.test(suiteForm.slice(0, 600))) {
      await walk.finding(page, {
        severity: 'major', kind: 'misleading', where: '/app/eval/suites, create form; /app/eval/suites/:id, Run',
        what: 'An eval suite is not tied to a dataset or to the agent: the form takes a capability, thresholds and one regex, and "Run" grades trial JSON the person pastes ([{"caseId":"sample","output":"hello world"}]). The dataset just made cannot be run through a suite.',
        why: 'The task "build a suite and run it on my dataset" has no path; a suite run grades whatever outputs are typed, not what the agent produces.',
        direction: 'Let a suite pick a dataset and run the agent on it, or rename it to make clear it grades pasted outputs.',
      });
    }
    await click(walk, page.getByRole('button', { name: /^Create suite/ }), 'Create suite (v1)');
    const suiteLink = page.getByRole('main').getByRole('row').getByRole('link', { name: DATASET, exact: true });
    if (!(await appears(suiteLink, 10_000))) {
      await walk.finding(page, {
        severity: 'major', kind: 'error', where: '/app/eval/suites, Create suite (v1)',
        what: `After "Create suite (v1)" no new row appears within ten seconds (toasts: ${(await walk.readToasts(page)).join(' | ') || 'none'}; alerts: ${(await page.getByRole('alert').allInnerTexts()).join(' | ') || 'none'}).`,
        why: 'A person sees nothing happen and clicks again, making duplicate suites, or gives up.',
        direction: 'Show the created suite, or the error, at once.',
      });
      walk.step('reload the page');
      await page.reload();
    } else {
      walk.note(`suite created: toasts ${(await walk.readToasts(page)).join(' | ') || 'none'}`);
    }
    await click(walk, suiteLink.first(), `${DATASET} suite`);
    await page.waitForURL(/\/app\/eval\/suites\/[^/]+$/);
    await page.getByLabel('Trials JSON').waitFor();
    await fill(walk, page.getByLabel('Trials JSON'), JSON.stringify([{ caseId: 'france', output: 'Paris' }, { caseId: 'germany', output: 'Berlin' }], null, 2), 'Trials JSON');
    await click(walk, page.getByRole('button', { name: 'Grade pasted outputs' }), 'Grade pasted outputs');
    await appears(page.getByRole('region', { name: 'Selected run progress' }).getByText('completed'), 20_000);
    const failedTrial = page.getByRole('main').getByRole('listitem').filter({ hasText: 'Failed' });
    walk.note((await appears(failedTrial, 10_000))
      ? `suite run: failing trial found in "Selected trial results": ${(await failedTrial.first().innerText()).replace(/\s+/g, ' ')}`
      : 'suite run: no failing trial shown');
    await walk.scan(page, 'suite after a run');

    // Evaluate the release on the datasets (the run that actually executes the agent), from "New eval run".
    await sidebar(page, walk, 'Quality', 'Eval runs');
    await walk.scan(page, 'eval runs (empty)');
    const newRun = page.getByRole('main').getByRole('button', { name: /^(New eval run|Start an eval run)$/ }).first();
    if (!(await appears(newRun, 3_000))) {
      await walk.finding(page, {
        severity: 'major', kind: 'dead-end', where: '/app/eval, "New eval run"',
        what: '"New eval run" does not open a way to start a run.', why: 'The one call to action for evaluation leads nowhere a run can be started.',
        direction: 'Send "New eval run" to a form that picks capability, release and dataset.',
      });
      await openCapability(page, walk);
      await capabilitySection(page, walk, CAPABILITY, 'Evaluations');
    } else {
      await click(walk, newRun, 'New eval run');
      const dialog = page.getByRole('dialog', { name: 'New eval run' });
      await dialog.waitFor();
      walk.step(`choose Capability: ${CAPABILITY}`);
      await dialog.getByRole('combobox').click();
      await page.getByRole('option', { name: CAPABILITY, exact: true }).click();
      await click(walk, dialog.getByRole('button', { name: 'Continue' }), 'Continue');
      await page.waitForURL(/\/app\/capabilities\/[^/]+\/eval$/);
    }
    await page.getByRole('button', { name: 'Evaluate release' }).waitFor();
    await walk.scan(page, 'capability eval');
    walk.note(`release select shows: ${(await page.getByRole('main').getByRole('combobox').first().innerText()).replace(/\s+/g, ' ')}`);
    await click(walk, page.getByRole('button', { name: 'Evaluate release' }), 'Evaluate release');
    await appears(page.getByRole('region', { name: /Notifications/ }).getByText(/evaluat/i), 5_000);
    const toasts = (await walk.readToasts(page)).filter((toast) => /evaluat/i.test(toast));
    walk.note(`Evaluate release toasts: ${toasts.join(' | ')}`);
    const runRows = page.getByRole('main').getByRole('row').filter({ hasText: /passed|failed/ });
    let finished = false;
    for (let waited = 0; waited < 90_000 && !finished; waited += 2_000) {
      finished = (await runRows.count()) >= 2 && (await page.getByRole('main').getByRole('row').filter({ hasText: /running/ }).count()) === 0;
      if (!finished) await page.waitForTimeout(2_000);
    }
    const runTexts = (await runRows.allInnerTexts()).map((row) => row.replace(/\s+/g, ' '));
    walk.note(`release evaluation runs: ${runTexts.join(' || ') || 'none'}`);
    if (runTexts.length === 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'error', where: '/app/capabilities/:id/eval, Evaluate release',
        what: `No eval run finished within 90 seconds of "Evaluate release" (toasts: ${toasts.join(' | ') || 'none'}).`,
        why: 'The person cannot find a failing case.', direction: 'Show the evaluation as soon as it starts.',
      });
      walk.fail('release evaluation did not finish');
      return;
    }
    if (!/dataset|capitals/i.test(await page.getByRole('main').getByRole('table').last().innerText())) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/capabilities/:id/eval, Recent runs',
        what: `The release evaluation made one run per dataset, but the Recent runs table names neither the dataset nor the release (columns: Run, Scorer, Score, Status, Started), so the run of "${DATASET}" and the sealed "${SEALED_DATASET}" look alike.`,
        why: 'To find a dataset\'s failing case a person opens the runs one by one.',
        direction: 'Show the dataset (with a sealed marker) and the release version on each run.',
      });
    }
    // The failing run is the one to open; a person picks the run marked failed.
    const failedRun = page.getByRole('main').getByRole('row').filter({ hasText: /failed/ }).first();
    const target = (await failedRun.count()) > 0 ? failedRun : runRows.first();
    await click(walk, target, (await failedRun.count()) > 0 ? 'the failed eval run' : 'the newest eval run');
    await page.waitForURL(/\/app\/eval\/[^/]+$/);
    await page.getByRole('heading', { name: 'Per-case results' }).waitFor();
    const failRows = page.getByRole('row').filter({ has: page.getByText('fail', { exact: true }) });
    const passRows = page.getByRole('row').filter({ has: page.getByText('pass', { exact: true }) });
    await appears(failRows.or(passRows), 15_000);
    const failTexts = (await failRows.allInnerTexts()).map((row) => row.replace(/\s+/g, ' '));
    walk.note(`release evaluation run page: ${failTexts.length} failing and ${await passRows.count()} passing case(s); failing: ${failTexts.join(' || ') || 'none'}`);
    if (failTexts.length >= 2 && (await passRows.count()) === 0 && failTexts.every((row) => /\bParis\b/.test(row))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'misleading', where: '/app/capabilities/:id/datasets, Expected answer; /app/eval/:runId',
        what: 'Both cases fail although the agent answered "Paris" and one case expects Paris: the scorer does not compare a plain-text answer with a plain-text expected value.',
        why: 'Every correctly written case fails, so no release of a plain-text agent can pass its evaluation gate.',
        direction: 'Compare text with text, and show expected next to actual on the failing case.',
      });
    } else if (failTexts.length === 1 && (await passRows.count()) === 1) {
      walk.note('the case expecting Paris passed and the one expecting Lyon failed: the failing case is located');
    }
    const runPage = await mainText(page);
    if (!/France, wrong expectation|Lyon/.test(runPage)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/eval/:runId, Per-case results',
        what: 'Per-case results name a case by id or "Case N", and show Actual but not the case\'s input, expected value or description, so a failing row cannot be matched to the case that was written.',
        why: 'Finding *why* a case failed needs what was expected next to what came back.',
        direction: 'Show the case description, input and expected beside Actual.',
      });
    }
    await walk.scan(page, 'eval run detail');

    // The non-admin: the sealed dataset's cases and its run.
    const datasets = await (await org.api.get('/api/datasets', { headers: org.headers, params: { capabilityId: city.capabilityId } })).json() as { items: Array<{ id: string; sealed: boolean; name: string }> };
    const sealed = datasets.items.find((item) => item.sealed);
    if (!sealed) {
      walk.note('no sealed dataset exists, so the non-admin check was not walked');
      return;
    }
    await signIn(page, editor);
    walk.step('sign in as Eli Editor (non-admin)');
    await page.goto('/app');
    await openCapability(page, walk);
    await capabilitySection(page, walk, CAPABILITY, 'Datasets');
    await click(walk, page.getByRole('main').getByRole('button', { name: SEALED_DATASET, exact: true }), `${SEALED_DATASET} dataset`);
    const hidden = await appears(page.getByText('Cases hidden'), 10_000);
    walk.note(`non-admin on the sealed dataset: ${hidden ? '"Cases hidden"' : (await mainText(page)).slice(0, 300)}`);
    if (!hidden && /held out: France/.test(await mainText(page))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/capabilities/:id/datasets as a non-admin',
        what: 'A non-admin sees the cases of a sealed dataset.', why: 'Sealed cases are exposed to the people they are meant to be hidden from.',
        direction: 'Withhold a sealed dataset\'s cases from non-admins.',
      });
    }
    await walk.scan(page, 'sealed dataset as non-admin');

    await sidebar(page, walk, 'Quality', 'Eval runs');
    walk.viaApi('read the sealed dataset\'s id through the API to pick its run out of the list, which names datasets only by id');
    const sealedRow = page.getByRole('main').getByRole('row').filter({ hasText: sealed.id });
    if (!(await appears(sealedRow, 10_000))) {
      walk.note(`non-admin: the eval runs list did not show the sealed run; list: ${(await mainText(page)).slice(0, 400)}`);
      return;
    }
    const rowText = (await sealedRow.first().innerText()).replace(/\s+/g, ' ');
    if (!/sealed|holdout/i.test(rowText)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'jargon', where: '/app/eval, runs table (Release and Dataset columns)',
        what: `Eval runs list their release and dataset as raw UUIDs ("${rowText.slice(0, 140)}"), with no names and no sealed marker.`,
        why: 'A person cannot tell which run is which without copying ids into other pages.',
        direction: 'Show capability, version and dataset names, and mark sealed datasets.',
      });
    }
    await click(walk, sealedRow.first().getByRole('link').first(), 'the sealed dataset\'s run');
    await page.waitForURL(/\/app\/eval\/[^/]+$/);
    if (await appears(page.getByText('Results withheld'), 15_000)) {
      walk.note('non-admin: the sealed run says "Results withheld" and shows its score and counts');
    } else {
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/eval/:runId as a non-admin',
        what: `A non-admin opening a sealed run did not see "Results withheld": ${(await mainText(page)).slice(0, 300)}`,
        why: 'Sealed cases may be exposed to the people they are meant to be hidden from.', direction: 'Withhold sealed per-case detail.',
      });
    }
    await walk.scan(page, 'sealed run as non-admin');
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
