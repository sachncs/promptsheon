import { test, type Page } from '@playwright/test';
import { appears, capabilitySection, click, fill, sidebar, Walk } from './helpers/walk';
import { signIn, walkOrg } from './helpers/org';
import { GO_LIVE_CUTOFF } from '../e2e/helpers/intents';

// Task 2: build a first agent from an intent and run it once. Done when the
// output, its cost and its trace are visible. Starts at /app as the admin of
// task 1. The request and every answer are the ones tier 14 recorded, so the
// intent's model calls replay; nothing else about the agent was recorded.

const REQUEST = 'An agent that reads each new customer review of our app and tags it as praise, complaint or feature request, so the product team can see trends. It never replies to the reviewer.';
const ANSWER = 'Yes, assume that.';
const REVIEW = '{"review_id":"r1","platform":"app_store","rating":5,"title":"Great","body":"Love the new dark mode","created_at":"2026-12-01T00:00:00Z","language":"en"}';

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

test('task 2: build a first agent from an intent and run it once', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(2, 'Build a first agent from an intent and run it once');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');
    await page.getByRole('heading', { level: 1 }).waitFor();
    const dashboard = await mainText(page);
    if (/DAG editor, compile it into an immutable manifest/.test(dashboard)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'jargon', where: '/app, welcome panel',
        what: 'The welcome panel\'s "three-step setup" is "author a capability in the DAG editor, compile it into an immutable manifest, and run your first release"; it does not mention Intents, the guided way to build an agent from a description, and its buttons go to the DAG editor, the registry and the docs.',
        why: 'A newcomer is steered to the expert DAG editor and to terms (DAG, manifest, compile) before they have built anything.',
        direction: 'Lead the welcome with "Describe the agent you want" (Intents), and keep the editor as the advanced path.',
      });
    }
    await sidebar(page, walk, 'Build', 'Intents');
    await page.getByLabel('Request').waitFor();
    await walk.scan(page, 'intents list (empty)');
    await fill(walk, page.getByLabel('Request'), REQUEST, 'Request');
    await click(walk, page.getByRole('button', { name: 'Draft intent' }), 'Draft intent');
    await page.waitForURL(/\/app\/intents\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    await page.getByRole('heading', { name: 'What we understood' }).waitFor();
    const questions = await page.locator('textarea[id^="answer-"]').count();
    walk.note(`the first draft asks ${questions} questions and shows ${await page.getByRole('listitem', { name: /^Example / }).count()} examples`);
    await walk.scan(page, 'intent draft');

    // Answer every question, round after round.
    const questionHeading = page.getByRole('heading', { name: 'Questions that would change what gets built' });
    let rounds = 0;
    while (await questionHeading.isVisible() && rounds < 8) {
      rounds += 1;
      for (const field of await page.locator('textarea[id^="answer-"]').all()) await fill(walk, field, ANSWER, 'an answer');
      const before = await page.getByText(/^Version \d+/).textContent();
      await click(walk, page.getByRole('button', { name: /^Send \d+ answers?$/ }), 'Send answers');
      await page.getByText(/^Version \d+/).filter({ hasNotText: before ?? '' }).waitFor({ timeout: 60_000 });
    }
    walk.note(`questions took ${rounds} round(s) of answers`);

    // Accept each example.
    for (let guard = 0; guard < 12; guard += 1) {
      const unreviewed = page.getByRole('listitem', { name: /^Example / }).filter({ hasText: 'Not reviewed' });
      if ((await unreviewed.count()) === 0) break;
      const name = await unreviewed.first().getAttribute('aria-label');
      await click(walk, unreviewed.first().getByRole('button', { name: 'Accept' }), `Accept ${name ?? 'example'}`);
      await page.getByRole('listitem', { name: name ?? '' }).filter({ hasText: 'Accepted' }).waitFor();
    }
    const versionLabel = (await page.getByText(/^Version \d+/).first().textContent()) ?? '';
    const versionNumber = Number(/\d+/.exec(versionLabel)?.[0] ?? '0');
    if (versionNumber >= 6) {
      await walk.finding(page, {
        severity: 'minor', kind: 'misleading', where: '/app/intents/:id, Examples > Accept, and the Versions list',
        what: `Accepting each example creates a new intent version: one draft, its answers and four accepts made "${versionLabel}", and the Versions list repeats each example's whole JSON twice ("… → not reviewed → … → accepted").`,
        why: 'The version history meant for auditing what was confirmed fills with clicks; "Confirm version N" names a number the person never chose.',
        direction: 'Batch example reviews into the version being confirmed, and show a short label instead of the full JSON.',
      });
    }
    await click(walk, page.getByRole('button', { name: /^Confirm version/ }), 'Confirm version');
    await page.getByText('This version is confirmed.').waitFor();
    await click(walk, page.getByRole('button', { name: /^Plan version \d+$/ }), 'Plan version');
    await page.getByRole('listitem', { name: /^Agent / }).first().waitFor({ timeout: 60_000 });
    await walk.scan(page, 'intent planned');
    const buildButton = page.getByRole('button', { name: /^Build version \d+$/ });
    if (await buildButton.isDisabled()) {
      walk.note('"Build version N" is disabled until the optional-looking "New capability name" is filled; nothing says the name is required.');
    }
    await fill(walk, page.getByLabel('New capability name'), 'Review tagger', 'New capability name');
    // The plan declares the settings its agent reads; building asks for them, and the go-live cutoff is one.
    const settings = page.getByRole('group', { name: 'Settings for this version' });
    if (await settings.count()) {
      const cutoff = settings.getByLabel(/cutoff/i);
      if (await cutoff.count()) await fill(walk, cutoff.first(), GO_LIVE_CUTOFF, 'go-live cutoff setting');
      else walk.note('the plan declares settings, but none is the go-live cutoff');
    } else {
      walk.note('building asked for no settings, so the go-live cutoff the intent declares will be missing from every run');
    }
    await click(walk, buildButton, 'Build version');
    const built = page.getByRole('listitem', { name: /^Build of version \d+$/ });
    await built.waitFor({ timeout: 60_000 });
    walk.note(`build: ${(await built.innerText()).split('\n')[0]}`);

    // Run it once, from the intent page's "Run a task".
    const runTask = page.getByRole('button', { name: 'Run task' });
    if (!(await appears(runTask, 10_000))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'dead-end', where: '/app/intents/:id after a build',
        what: 'No way to run the built agent appeared on the intent page.', why: 'The task cannot finish.', direction: 'Offer a run next to the build.',
      });
      walk.fail('no run control after build');
    } else {
      const form = page.locator('form').filter({ has: runTask });
      for (const field of await form.getByRole('textbox').all()) await fill(walk, field, REVIEW, 'task input (new_review JSON)');
      await click(walk, runTask, 'Run task');
      const outcome = page.getByRole('region', { name: 'Outcome' });
      const ended = await appears(outcome.getByText(/^(Delivered|Incomplete|Failed)$/), 180_000);
      const outcomeText = ended ? (await outcome.innerText()).replace(/\s+/g, ' ') : '(the task was still running after three minutes)';
      walk.note(`Run task outcome: ${outcomeText.slice(0, 600)}`);
      if (/no recorded Claude exchange|responded 501/.test(outcomeText)) {
        await walk.finding(page, {
          severity: 'blocker', kind: 'recording-blocker', where: '/app/intents/:id, Run a task',
          what: `The built agent's model call has no recorded Claude exchange, so the replay refuses it and the task ends: "${outcomeText.slice(0, 220)}".`,
          why: 'The walk cannot see the built agent\'s output, cost and trace; this is a limit of the recordings, not a product defect.',
          direction: 'Record one run of the intent-built Review tagger so this journey can be walked end to end.',
        });
        walk.fail('Run task on the intent-built agent: no recorded model exchange');
      } else if (!ended) {
        walk.fail('Run task did not end within three minutes');
      } else if (/^Incomplete/.test(outcomeText) && /not available to this run|no configured|setting was not/i.test(outcomeText)) {
        await walk.finding(page, {
          severity: 'major', kind: 'dead-end', where: '/app/intents/:id, Run a task',
          what: `The built agent ran three attempts and stopped each time for a setting the intent requires but the run form never asks for: "${outcomeText.slice(0, 260)}".`,
          why: 'A first-time builder cannot get a result from their agent: the task form offers only the input channels, so the agent refuses to work and the outcome ends Incomplete.',
          direction: 'Ask for the settings the intent declares (such as a go-live cutoff) when the agent is built or a task is run, and pass them to the agent.',
        });
      } else if (!/^Delivered/.test(outcomeText)) {
        walk.note('the task ended without delivering; see the outcome note');
      }
      if (/\{"type":"error"/.test(outcomeText)) {
        await walk.finding(page, {
          severity: 'minor', kind: 'error', where: '/app/intents/:id, Run a task > Outcome',
          what: 'A failed model call is shown as the provider\'s raw JSON error body ("Anthropic responded 501: {\\"type\\":\\"error\\",…}"), followed by every criterion listed as "Not met · … not verified".',
          why: 'The one useful sentence is buried in JSON, and "Not met" for criteria that were never checked reads as the agent failing them.',
          direction: 'Summarise the provider error in a sentence and mark unchecked criteria as "not checked", not "not met".',
        });
      }
      if (/did not complete/.test(outcomeText) && !/provider|model|Claude|501|refus/i.test(outcomeText)) {
        await walk.finding(page, {
          severity: 'major', kind: 'error', where: '/app/intents/:id, Run a task > Outcome',
          what: `When the model provider refuses every call, the outcome says only "${outcomeText.slice(0, 160)}", and lists every criterion as "not verified"; it does not say the model call failed or why.`,
          why: 'A person cannot tell a broken provider or key from an agent that did the wrong thing, so they cannot fix it.',
          direction: 'Surface the run\'s own error (provider refused, timeout, budget) at the top of the outcome, with a link to the failed run.',
        });
      }
      await walk.scan(page, 'intent outcome');
    }

    // The one recorded agent run a newcomer can make: the DAG editor's
    // "Customer support triage" template and its Run preview. It shows
    // where a run's output, cost and trace are found.
    await sidebar(page, walk, 'Build', 'DAG editor');
    const template = page.getByRole('button', { name: /customer support triage/i });
    await template.waitFor();
    await walk.scan(page, 'DAG editor (new)');
    await click(walk, template, 'Customer support triage template');
    await fill(walk, page.getByLabel('Or create capability'), 'Support triage', 'Or create capability');
    await click(walk, page.getByRole('button', { name: /^save/i }), 'Save');
    await page.waitForURL(/\/app\/editor\/[0-9a-f]{64}$/, { timeout: 30_000 });
    let previewBody = '';
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/api\/(manifest-runs|executions)/.test(request.url())) previewBody = request.postData() ?? '';
    });
    const inputBoxes = await page.getByRole('main').getByRole('textbox', { name: /input/i }).count();
    if (inputBoxes > 0) {
      await fill(walk, page.getByRole('textbox', { name: 'Preview input' }), 'My order #1234 arrived damaged and I need a replacement before Friday.', 'Preview input');
    }
    await click(walk, page.getByRole('button', { name: /run preview/i }), 'Run preview');
    await page.waitForURL(/\/app\/(traces|executions)/, { timeout: 60_000 });
    if (previewBody.includes('Summarize this customer support request') && inputBoxes === 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/editor/:hash, Run preview',
        what: 'Run preview takes no input: it always sends the fixed text "Summarize this customer support request and identify its urgency." whatever the agent is for (the Review tagger built from the intent gets the same text).',
        why: 'A person cannot try their agent on their own case; for most agents the preview is meaningless.',
        direction: 'Ask for the preview input, prefilled from the agent\'s input schema or an accepted example.',
      });
    }
    walk.note(`Run preview landed on ${new URL(page.url()).pathname}`);
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.waitForTimeout(1_500);
    const landing = await mainText(page);
    walk.note(`landing page text: ${landing.slice(0, 700)}`);
    await walk.scan(page, 'after Run preview');
    if (/raw-string SHA256 cost/.test(landing)) {
      await walk.finding(page, {
        severity: 'polish', kind: 'jargon', where: '/app/traces, COST (7D) tile',
        what: 'The cost tile is captioned "per execution, raw-string SHA256 cost".',
        why: 'The caption means nothing to a person reading their spend.',
        direction: 'Caption it in plain words, e.g. "average per run".',
      });
    }
    const listShowsOutput = /didn't include the customer support message|didn.t come through/i.test(landing);
    if (!listShowsOutput) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/traces (where Run preview lands)',
        what: 'Run preview ends on the organisation-wide Traces list, not on the run just made; the person has to pick their run out of "Recent runs" to see anything about it.',
        why: 'The first thing a person wants after running is the answer.',
        direction: 'Open the run itself when the preview ends.',
      });
    }

    // Open the newest run from the list, as a person would.
    const recent = page.getByRole('main').getByRole('link', { name: /^manifest:/ }).first();
    if (await appears(recent, 5_000)) await click(walk, recent, 'the newest run in Recent runs');
    else await click(walk, page.getByRole('main').getByRole('row').nth(1), 'the newest run row');
    await page.waitForURL(/\/app\/traces\/[^/]+$/);
    await page.getByRole('heading', { name: 'Span tree' }).waitFor();
    const trace = await mainText(page);
    walk.note(`trace page: ${trace.slice(0, 500)}`);
    const traceOutput = /didn't include|didn.t come through|nothing to summarize/i.test(trace);
    const traceCost = /COST \$\d/i.test(trace);
    const executionLink = page.getByRole('main').getByRole('link', { name: /execution|output|run/i });
    walk.note(`trace page: output ${traceOutput ? 'shown' : 'not shown'}, cost ${traceCost ? 'shown' : 'not shown'}, spans shown; links on the page: ${(await page.getByRole('main').getByRole('link').allInnerTexts()).join(', ')}`);
    await walk.scan(page, 'trace detail');
    if (!traceOutput && (await executionLink.count()) === 0) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/traces/:id, Run summary and Span tree',
        what: 'The trace shows duration, tokens, cost and four spans, but not what the agent answered: spans do not expand, every evidence record is "redacted payload", and the executionId is printed truncated with no link to the run page that holds the output.',
        why: 'Output, cost and trace live on two pages that do not link to each other; from the trace a person cannot find the answer.',
        direction: 'Link the trace and its execution both ways, and show each span\'s output on the trace.',
      });
    }

    // The run page itself, from the trace's own link.
    const openRun = page.getByRole('main').getByRole('link', { name: 'Open run' });
    if (await appears(openRun, 10_000)) {
      await click(walk, openRun, 'Open run (trace)');
    } else {
      walk.fail('output of a run: no path from the trace or the capability to the run page');
      const executions = await org.api.get('/api/executions', { headers: org.headers });
      const items = ((await executions.json()) as { items: Array<{ id: string }> }).items;
      walk.viaApi('looked up the execution id, since the trace does not link its run');
      walk.step('type the run URL');
      await page.goto(`/app/executions/${items[0]?.id ?? ''}`);
    }
    await page.getByText('Outputs', { exact: true }).waitFor();
    // The links to the trace and the capability come with the run's own record, a moment after the page.
    await appears(page.getByRole('main').getByRole('link', { name: 'Open trace' }), 10_000);
    const detail = await mainText(page);
    walk.note(`run page: ${detail.slice(0, 900)}`);
    if (/Back to releases/.test(detail)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'dead-end', where: '/app/executions/:id, back link',
        what: 'A run made from the editor preview opens with a "Back to releases" link; the page has no link to its trace or its capability.',
        why: 'The way back leads somewhere the person never came from, and the trace is unreachable from here.',
        direction: 'Link back to where the run came from and to its trace.',
      });
    }
    if (/didn't include the customer support message|didn.t come through/i.test(detail)) {
      walk.note('the preview\'s own output says the input held no support message: the fixed preview text gives the agent nothing to work on');
    }
    if (/micros \/ 1,000,000/.test(detail)) {
      await walk.finding(page, {
        severity: 'polish', kind: 'jargon', where: '/app/executions/:id, COST tile',
        what: 'The cost tile reads "$0.0007 micros / 1,000,000"; the Outputs panel is raw JSON per node with costUsd to 16 decimals.',
        why: 'The unit caption contradicts the dollar figure, and the answer is buried in JSON.',
        direction: 'Show cost in dollars only and render each node\'s output as text.',
      });
    }
    walk.note(`run page links: ${(await page.getByRole('main').getByRole('link').allInnerTexts()).join(', ')}`);
    await walk.scan(page, 'run detail');

    // Can the run page (output) be reached from the capability?
    await sidebar(page, walk, 'Build', 'Registry');
    await click(walk, page.getByRole('link', { name: 'Support triage', exact: true }).first(), 'Support triage in the registry');
    await page.getByRole('heading', { level: 1, name: 'Support triage' }).waitFor();
    const reachedRuns = await capabilitySection(page, walk, 'Support triage', 'Runs');
    walk.note(`capability section bar: ${reachedRuns ? 'Runs reached from the capability page' : 'no Runs link'}`);
    if (!reachedRuns) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/capabilities/:id',
        what: 'The capability page has no way to its runs: /app/capabilities/:id/executions exists, but is linked only from an intent page.',
        why: 'The run page is the only page that shows an agent\'s output; a person who did not start from an intent cannot reach it.',
        direction: 'Add Runs, Datasets, Evals and Releases to the capability page\'s own navigation.',
      });
    } else {
      await page.getByRole('heading', { level: 1 }).waitFor();
      await walk.scan(page, 'capability runs');
      walk.note(`capability runs page: ${(await mainText(page)).slice(0, 400)}`);
    }
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
