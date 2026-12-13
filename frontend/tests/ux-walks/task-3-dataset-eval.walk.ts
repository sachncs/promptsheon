import { expect, test, type Page } from '@playwright/test';
import { appears, click, fill, sidebar, Walk } from './helpers/walk';
import { cityCapability, member, signIn, walkOrg, type WalkOrg } from './helpers/org';
import { CITY_QUESTION } from '../e2e/helpers/city-agent';

// Task 3: create a dataset including a sealed held-out case, build an eval
// suite, run it, and find the failing case. Done when the failure is located
// and a non-admin sees a sealed run's per-case detail withheld. Starts at /app
// as the admin. Preconditions (API): the City namer capability, the one agent
// whose model call is recorded, with a dev release to evaluate; and a
// non-admin editor. The sealed dataset is the one an intent build makes
// (task 2's Review tagger), the only place a sealed dataset comes from.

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

test('task 3: dataset with a sealed case, eval suite, failing case, sealed detail withheld', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(3, 'Dataset with a sealed held-out case, eval suite, failing case');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  const city = await cityCapability(org, 'City namer');
  await devRelease(org, city.capabilityId);
  walk.viaApi('precondition: City namer capability (recorded agent), version 1 with one run, and a dev release of it');
  const editor = await member(org, 'Eli Editor', 'eli@acme.test', 'editor');
  walk.viaApi('precondition: Eli Editor, a non-admin member (org role editor)');
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');

    // Look for the capability's datasets the way a person would.
    await sidebar(page, walk, 'Build', 'Registry');
    await click(walk, page.getByRole('link', { name: 'City namer' }).first(), 'City namer');
    await page.getByRole('heading', { level: 1, name: 'City namer' }).waitFor();
    for (const tab of await page.getByRole('tab').all()) {
      walk.step(`click tab ${await tab.innerText()}`);
      await tab.click();
    }
    const datasetLinks = await page.getByRole('main').getByRole('link', { name: /dataset|eval/i }).count();
    if (datasetLinks === 0) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'missing-affordance', where: '/app/capabilities/:id (all four tabs)',
        what: 'No link from a capability to its datasets or evaluations; /app/capabilities/:id/datasets and /app/capabilities/:id/eval are not linked from anywhere in the console.',
        why: 'A person cannot create a dataset or evaluate a release without being told the URL.',
        direction: 'Add Datasets and Evaluations to the capability page.',
      });
    }
    // The Quality section is the next place to look.
    await sidebar(page, walk, 'Quality', 'Eval runs');
    await page.getByRole('heading', { level: 1 }).waitFor();
    await walk.scan(page, 'eval runs (empty)');
    const newRun = page.getByRole('main').getByRole('link', { name: 'New eval run' });
    if (await appears(newRun, 3_000)) {
      await click(walk, newRun, 'New eval run');
      await page.waitForURL((url) => url.pathname !== '/app/eval', { timeout: 10_000 }).catch(() => undefined);
      const landed = new URL(page.url()).pathname;
      if (landed === '/app/capabilities') {
        await walk.finding(page, {
          severity: 'major', kind: 'dead-end', where: '/app/eval, "New eval run" and "Open a release" buttons',
          what: '"New eval run" (and the empty state\'s "Open a release") open the capability registry, whose capability pages have no way to the eval or dataset pages: a loop with no exit.',
          why: 'The one call to action for evaluation leads nowhere a run can be started.',
          direction: 'Send "New eval run" to a form that picks capability, release and dataset.',
        });
      }
    }
    walk.fail('datasets and capability evaluations: reachable only by typing their URL');

    // Datasets, by URL.
    walk.step('type /app/capabilities/:id/datasets');
    await page.goto(`/app/capabilities/${city.capabilityId}/datasets`);
    await page.getByLabel('Name').waitFor();
    await walk.scan(page, 'datasets (empty)');
    await fill(walk, page.getByLabel('Name'), 'capitals', 'dataset Name');
    const sealOption = page.getByRole('main').getByText(/seal|held.?out/i);
    if ((await sealOption.count()) === 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/capabilities/:id/datasets, Create dataset and Add case forms',
        what: 'Neither form can seal a dataset or hold a case out: there is no sealed or held-out control, and the create-dataset API accepts no such field. A sealed dataset exists only when an intent build makes one ("Intent vN sealed test cases").',
        why: 'An admin cannot keep their own test cases away from the people tuning the agent, which is what sealing is for.',
        direction: 'Offer "Sealed (admins only)" on dataset creation and say what it hides from whom.',
      });
    }
    await click(walk, page.getByRole('button', { name: 'Create dataset' }), 'Create dataset');
    await click(walk, page.getByRole('button', { name: 'capitals' }), 'capitals dataset');
    const inputs = page.getByLabel('Inputs (JSON)');
    const expected = page.getByLabel('Expected (JSON)');
    const description = page.getByLabel('Description (optional)');
    const cases: Array<{ input: string; output: string; label: string }> = [
      { input: CITY_QUESTION, output: 'Paris', label: 'France' },
      { input: CITY_QUESTION, output: 'Lyon', label: 'France, wrong expectation' },
    ];
    for (const item of cases) {
      await fill(walk, inputs, JSON.stringify({ input: item.input }), 'Inputs (JSON)');
      await fill(walk, expected, JSON.stringify({ output: item.output }), 'Expected (JSON)');
      await fill(walk, description, item.label, 'Description');
      await click(walk, page.getByRole('button', { name: /add case/i }), 'Add case');
      await appears(page.getByRole('region', { name: /Notifications/ }).getByText('Case added'), 5_000);
    }
    const afterCases = await mainText(page);
    if (!afterCases.includes('France, wrong expectation')) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/capabilities/:id/datasets, after Add case',
        what: 'Cases added to a dataset are never listed: after two "Case added" toasts the page shows no case, no count and no way to view, edit or delete one.',
        why: 'A person cannot check what they added, fix a typo or see what a dataset holds.',
        direction: 'List the selected dataset\'s cases under it, with edit and delete.',
      });
    }
    walk.note('Inputs and Expected must be typed as JSON; the form gives no hint of the shape the agent or the scorer expects (e.g. {"input": …} / {"output": …}).');
    await walk.scan(page, 'datasets with a selected dataset');

    // Build an eval suite.
    await sidebar(page, walk, 'Quality', 'Suites');
    await page.getByLabel('Suite name').waitFor();
    await walk.scan(page, 'suites (empty)');
    walk.step('choose Capability: City namer');
    await page.getByRole('combobox', { name: 'Capability' }).click();
    await page.getByRole('option', { name: /City namer/ }).first().click();
    await fill(walk, page.getByLabel('Suite name'), 'capitals', 'Suite name');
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
    const suitesBefore = await page.getByRole('main').getByRole('row').filter({ hasText: 'capitals' }).count();
    await click(walk, page.getByRole('button', { name: /^Create suite/ }), 'Create suite (v1)');
    await page.waitForTimeout(8_000);
    if ((await page.getByRole('main').getByRole('row').filter({ hasText: 'capitals' }).count()) === suitesBefore) {
      const formName = await page.getByLabel('Suite name').inputValue();
      await walk.finding(page, {
        severity: 'major', kind: 'error', where: '/app/eval/suites, Create suite (v1)',
        what: `After "Create suite (v1)" nothing changes: no new row, no toast, no error, and the form keeps "${formName}". The server did create the suite (POST /api/eval-suites answered 201); it appears only after a page reload. The page's client expects the suite at the top level of the response and the server wraps it, so the create is treated as failed and the error is not shown.`,
        why: 'A person sees nothing happen and clicks again, making duplicate suites, or gives up.',
        direction: 'Read the created suite from the server\'s response shape and show errors from this form.',
      });
      walk.step('reload the page');
      await page.reload();
    }
    await click(walk, page.getByRole('main').getByRole('row').filter({ hasText: 'capitals' }).first(), 'capitals suite row');
    await page.waitForURL(/\/app\/eval\/suites\/[^/]+$/);
    await page.getByLabel('Trials JSON').waitFor();
    await fill(walk, page.getByLabel('Trials JSON'), JSON.stringify([{ caseId: 'france', output: 'Paris' }, { caseId: 'germany', output: 'Berlin' }], null, 2), 'Trials JSON');
    await click(walk, page.getByRole('button', { name: 'Run', exact: true }), 'Run');
    const progress = page.getByRole('region', { name: 'Selected run progress' });
    await appears(progress.getByText('completed'), 20_000);
    const failed = page.getByRole('main').getByRole('listitem').filter({ hasText: 'Failed' });
    if (await appears(failed, 10_000)) {
      walk.note(`suite run: failing trial found in "Selected trial results": ${(await failed.first().innerText()).replace(/\s+/g, ' ')}`);
    } else {
      walk.note('suite run: no failing trial shown');
    }
    await walk.scan(page, 'suite after a run');

    // Evaluate the release on the dataset (the run that actually executes the agent).
    walk.step('type /app/capabilities/:id/eval');
    await page.goto(`/app/capabilities/${city.capabilityId}/eval`);
    await page.getByRole('button', { name: 'Evaluate release' }).waitFor();
    await walk.scan(page, 'capability eval');
    await click(walk, page.getByRole('button', { name: 'Evaluate release' }), 'Evaluate release');
    const toasts = await walk.readToasts(page);
    walk.note(`Evaluate release toasts: ${toasts.join(' | ')}`);
    const runRow = page.getByRole('main').getByRole('row').filter({ hasText: /passed|failed|completed|running/ }).first();
    if (await appears(runRow, 60_000)) {
      await page.waitForTimeout(5_000);
      await page.reload();
      await click(walk, page.getByRole('main').getByRole('row').nth(1), 'the newest eval run');
      await page.waitForURL(/\/app\/eval\/[^/]+$/);
      await page.getByRole('heading', { level: 1 }).waitFor();
      const failRow = page.getByRole('row').filter({ hasText: 'fail' });
      if (await appears(failRow, 30_000)) {
        walk.note(`release evaluation: failing case located on the run page: ${(await failRow.first().innerText()).replace(/\s+/g, ' ')}`);
      } else {
        walk.note(`release evaluation run page: ${(await mainText(page)).slice(0, 600)}`);
      }
      const failRows = await page.getByRole('row').filter({ hasText: 'fail' }).allInnerTexts();
      const passRows = await page.getByRole('row').filter({ hasText: /\bpass\b/ }).count();
      walk.note(`release evaluation: ${failRows.length} failing and ${passRows} passing case(s)`);
      if (failRows.length >= 2 && passRows === 0 && failRows.every((row) => /\bParis\b/.test(row))) {
        await walk.finding(page, {
          severity: 'major', kind: 'misleading', where: '/app/capabilities/:id/datasets, Expected (JSON) field; /app/eval/:runId',
          what: 'The case written as the form asks, Expected (JSON) {"output":"Paris"}, fails although the agent answered "Paris": the deterministic scorer compares the whole expected value with the output text, so only a bare Paris (or "Paris") passes. Both cases fail with the same reason, "actual output does not match expected output".',
          why: 'Every correctly written case fails, so a person cannot tell a real failure from a format mistake, and no release built on such a dataset can pass its evaluation gate.',
          direction: 'Say what Expected is compared with (and show an example), or compare against the agent\'s declared output field.',
        });
      }
      const cells = await mainText(page);
      if (!/France, wrong expectation|Lyon/.test(cells)) {
        await walk.finding(page, {
          severity: 'minor', kind: 'missing-affordance', where: '/app/eval/:runId, Per-case results',
          what: 'Per-case results name a case by id or "Case N", and show Actual but not the case\'s input, expected value or description, so a failing row cannot be matched to the case that was written.',
          why: 'Finding *why* a case failed needs what was expected next to what came back.',
          direction: 'Show the case description, input and expected beside Actual.',
        });
      }
      await walk.scan(page, 'eval run detail');
    } else {
      await walk.finding(page, {
        severity: 'major', kind: 'error', where: '/app/capabilities/:id/eval, Evaluate release',
        what: `No eval run appeared within a minute of "Evaluate release" (toasts: ${toasts.join(' | ') || 'none'}).`,
        why: 'The person cannot find a failing case.', direction: 'Show the evaluation as soon as it starts.',
      });
    }

    // The sealed run: the intent-built Review tagger's sealed dataset.
    const capabilities = await (await org.api.get('/api/capabilities', { headers: org.headers })).json() as { items?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>;
    const tagger = (Array.isArray(capabilities) ? capabilities : capabilities.items ?? []).find((item) => item.name === 'Review tagger');
    if (!tagger) {
      walk.note('no intent-built Review tagger (task 2 did not run), so no sealed dataset exists; the sealed check was not walked');
      return;
    }
    const taggerRelease = await devRelease(org, tagger.id);
    walk.viaApi('precondition: a dev release of the intent-built Review tagger, whose capability holds the sealed dataset');
    walk.step('type /app/capabilities/:id/eval (Review tagger)');
    await page.goto(`/app/capabilities/${tagger.id}/eval`);
    await page.getByRole('button', { name: 'Evaluate release' }).waitFor();
    await click(walk, page.getByRole('button', { name: 'Evaluate release' }), 'Evaluate release (Review tagger)');
    // Every case fails here: the Review tagger has no recorded model exchange. The runs still exist.
    let sealedRunId: string | null = null;
    const datasets = await (await org.api.get('/api/datasets', { headers: org.headers, params: { capabilityId: tagger.id } })).json() as { items: Array<{ id: string; sealed: boolean; name: string }> };
    const sealed = datasets.items.find((item) => item.sealed);
    walk.note(`Review tagger datasets: ${datasets.items.map((item) => `${item.name}${item.sealed ? ' (sealed)' : ''}`).join(', ')}`);
    for (let poll = 0; poll < 60 && !sealedRunId; poll += 1) {
      const body = await (await org.api.get('/api/eval-runs', { headers: org.headers, params: { releaseId: taggerRelease ?? '' } })).json() as { items: Array<{ id: string; datasetId: string; status: string }> } | Array<{ id: string; datasetId: string; status: string }>;
      const runs = Array.isArray(body) ? body : body.items;
      sealedRunId = runs.find((run) => run.datasetId === sealed?.id && run.status !== 'running')?.id ?? null;
      if (!sealedRunId) await page.waitForTimeout(3_000);
    }
    if (!sealedRunId) {
      walk.note('the sealed dataset\'s evaluation did not end within three minutes; the non-admin check was not walked');
      return;
    }
    // The non-admin finds the run through the console.
    await signIn(page, editor);
    walk.step('sign in as Eli Editor (non-admin)');
    await page.goto('/app');
    await sidebar(page, walk, 'Quality', 'Eval runs');
    const sealedRow = page.getByRole('main').getByRole('row').filter({ hasText: sealed?.id ?? '' });
    if (await appears(sealedRow, 10_000)) {
      const rowText = (await sealedRow.first().innerText()).replace(/\s+/g, ' ');
      if (!/sealed|Intent v/i.test(rowText)) {
        await walk.finding(page, {
          severity: 'minor', kind: 'jargon', where: '/app/eval, runs table (Release and Dataset columns)',
          what: `Eval runs list their release and dataset as raw UUIDs ("${rowText.slice(0, 120)}"), with no names and no sealed marker.`,
          why: 'A person cannot tell which run is which without copying ids into other pages.',
          direction: 'Show capability, version and dataset names, and mark sealed datasets.',
        });
      }
      await click(walk, sealedRow.first(), 'the sealed dataset\'s run');
      await page.waitForURL(/\/app\/eval\/[^/]+$/);
      const withheld = page.getByText('Results withheld');
      if (await appears(withheld, 15_000)) {
        walk.note('non-admin: the sealed run says "Results withheld" and shows its score and counts');
      } else {
        await walk.finding(page, {
          severity: 'blocker', kind: 'error', where: '/app/eval/:runId as a non-admin',
          what: `A non-admin opening a sealed run did not see "Results withheld": ${(await mainText(page)).slice(0, 300)}`,
          why: 'Sealed cases may be exposed to the people they are meant to be hidden from.', direction: 'Withhold sealed per-case detail.',
        });
      }
      await walk.scan(page, 'sealed run as non-admin');
    } else {
      walk.note(`non-admin: the eval runs list did not show the sealed run; list: ${(await mainText(page)).slice(0, 400)}`);
      walk.step('type /app/eval/:runId');
      await page.goto(`/app/eval/${sealedRunId}`);
      walk.note(`non-admin on the sealed run by URL: ${(await appears(page.getByText('Results withheld'), 15_000)) ? 'Results withheld' : (await mainText(page)).slice(0, 300)}`);
    }
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
