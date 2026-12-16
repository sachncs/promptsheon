import { test, type Page } from '@playwright/test';
import { appears, click, fill, sidebar, Walk } from './helpers/walk';
import { agentsRepository, cityCapability, PROMPT_AFTER, PROMPT_BEFORE, PROMPT_PATH, signIn, walkOrg } from './helpers/org';

// Task 5: change an agent's prompt on a new branch, commit it and open a merge
// request. Done when the merge request shows the diff. Starts at /app as the
// admin. Preconditions (API): the City namer capability, and the team's
// "agents" repository whose protected main already holds the agent's prompt.

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

test('task 5: change a prompt on a new branch and open a merge request', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(5, 'Change a prompt on a new branch, commit, open a merge request');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  const city = await cityCapability(org, 'City namer (prompts)');
  await agentsRepository(org);
  walk.viaApi(`precondition: capability "City namer (prompts)", and repository "agents" whose protected main holds ${PROMPT_PATH}`);
  try {
    await signIn(page, org.admin);
    walk.step('open /app');
    await page.goto('/app');

    // Where does the agent's prompt live? Start from the agent.
    await sidebar(page, walk, 'Build', 'Registry');
    await click(walk, page.getByRole('link', { name: 'City namer (prompts)' }).first(), 'City namer (prompts)');
    await page.getByRole('heading', { level: 1, name: 'City namer (prompts)' }).waitFor();
    const capabilityPage = await mainText(page);
    const repoLinks = await page.getByRole('main').getByRole('link', { name: /repo|branch|source/i }).count();
    if (repoLinks === 0 && !/branch/i.test(capabilityPage)) {
      await walk.finding(page, {
        severity: 'major', kind: 'misleading', where: '/app/capabilities/:id and /app/repos/:id',
        what: 'Capabilities and repositories are separate version systems with no link between them: the capability page has versions but no branches and no repository, and the repository holds files with no capability. Changing a prompt file on a branch does not change the agent, and editing the agent (DAG editor) does not touch any branch.',
        why: 'A person asked to "change the agent\'s prompt on a branch" cannot tell which of the two is the agent; a merged prompt change silently never ships.',
        direction: 'Bind a capability to a repository path (or drop one of the two systems) and show the binding on both pages.',
      });
    }
    walk.note(`capability ${city.capabilityId} has no branch or repository control; going to Repositories as the only place with branches`);

    await sidebar(page, walk, 'Repositories', 'Repositories');
    await walk.scan(page, 'repositories');
    await click(walk, page.getByRole('link', { name: 'agents' }).first(), 'agents repository');
    await page.waitForURL(/\/app\/repos\/[0-9a-f-]{36}$/);
    await page.getByRole('tab', { name: 'Tree' }).waitFor();
    await click(walk, page.getByText(PROMPT_PATH).first(), PROMPT_PATH);
    await appears(page.getByText(PROMPT_BEFORE), 5_000);
    const editButton = page.getByRole('dialog').or(page.getByRole('main')).getByRole('button', { name: /^edit/i });
    if ((await editButton.count()) === 0) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/repos/:id, Tree tab, file view',
        what: `An open file is "Read-only view. Edit by staging a new version of this file on the left."; there is no Edit button, so changing one line means retyping the file\'s path in the commit form and pasting its whole content.`,
        why: 'Editing an existing prompt is the commonest change and takes the most typing; a mistyped path creates a new file instead.',
        direction: 'Add "Edit this file", which fills the commit form with the path and current content.',
      });
    }
    await walk.scan(page, 'repository file view');
    const fileDialog = page.getByRole('dialog', { name: PROMPT_PATH });
    if (await fileDialog.isVisible()) {
      walk.note('the file opens in a modal dialog that says "Edit by staging a new version of this file on the left", while covering the form it refers to');
      await click(walk, fileDialog.getByRole('button', { name: 'Close' }), 'Close the file dialog');
    }

    const form = page.getByRole('form', { name: 'Stage and commit a file' });
    await fill(walk, form.getByRole('textbox', { name: /^Path/ }), PROMPT_PATH, 'Path');
    await fill(walk, form.getByRole('textbox', { name: 'Content' }), PROMPT_AFTER, 'Content');
    await fill(walk, form.getByRole('textbox', { name: /^Commit message/ }), 'Ask for the capital city only', 'Commit message');
    const newBranch = form.getByRole('textbox', { name: /^New branch/ });
    if (await appears(newBranch, 3_000)) {
      walk.note(`protected main: the form proposes branch "${await newBranch.inputValue()}"`);
      await fill(walk, newBranch, 'change/capital-only', 'New branch');
    }
    await click(walk, page.getByRole('button', { name: /^Commit/ }).first(), 'Commit to new branch and open merge request');
    const opened = await page.waitForURL(/\/app\/merge-requests\/[0-9a-f-]+$/, { timeout: 15_000 }).then(() => true, () => false);
    if (!opened) {
      const alerts = (await page.getByRole('alert').allInnerTexts()).join(' | ');
      walk.note(`commit did not open a merge request; page says: ${alerts || (await mainText(page)).slice(0, 300)}`);
      walk.fail('commit to new branch did not open a merge request');
      return;
    }
    await page.getByRole('heading', { level: 1 }).waitFor();
    // The diff loads after the page itself; a person waits for "Loading the changes…" to finish.
    const diffTable = page.getByRole('region', { name: `Changes to ${PROMPT_PATH}` });
    const diffSettled = await appears(diffTable, 15_000)
      || await page.getByText('Loading the changes…').waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false);
    walk.note(`the Changes panel ${diffSettled ? 'finished loading' : 'was still loading after 20 s'}`);
    const mr = await mainText(page);
    walk.note(`merge request page: ${mr.slice(0, 900)}`);
    const showsDiff = mr.includes(PROMPT_AFTER) && (mr.includes(PROMPT_BEFORE) || /[-+]\s*Answer/.test(mr));
    const showsPath = mr.includes(PROMPT_PATH);
    if (!showsDiff) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'missing-affordance', where: '/app/merge-requests/:id',
        what: `The merge request shows title, branches, description, comments, approvals and a source commit id, but no diff (Changes panel: ${(await page.getByRole('main').getByText(/^Changes$/).locator('xpath=ancestor::*[2]').innerText().catch(() => 'absent')).replace(/\s+/g, ' ').slice(0, 200)}): ${showsPath ? 'the changed file is named (in the description)' : 'the changed file is not named'}, and ${mr.includes(PROMPT_AFTER) ? 'its new text appears without the old' : 'neither its old nor its new text appears'}.`,
        why: 'A reviewer cannot see what they are approving; the review is a formality.',
        direction: 'Show the changed files with a line diff against the target branch.',
      });
      walk.fail('merge request has no diff');
    }
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(mr.slice(0, 200))) {
      await walk.finding(page, {
        severity: 'polish', kind: 'jargon', where: '/app/merge-requests/:id, subtitle',
        what: 'The subtitle names the author by user UUID ("change/capital-only → main · <uuid>").',
        why: 'Reviewers cannot see who wrote the change.', direction: 'Show the author\'s name.',
      });
    }
    // The repository's own diff page, if the person finds it.
    const diffLinks = await page.getByRole('main').getByRole('link', { name: /diff|compare|changes|commit/i }).count();
    walk.note(`links on the merge request: ${(await page.getByRole('main').getByRole('link').allInnerTexts()).join(', ') || 'none'} (${diffLinks} look like a diff or commit)`);
    await walk.scan(page, 'merge request');
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
