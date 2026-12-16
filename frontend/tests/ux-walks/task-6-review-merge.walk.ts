import { expect, test, type Page } from '@playwright/test';
import { appears, click, fill, rowReachableByKeyboard, sidebar, Walk } from './helpers/walk';
import { agentsRepository, member, PROMPT_AFTER, PROMPT_PATH, signIn, walkOrg, type WalkOrg } from './helpers/org';

// Task 6: a reviewer approves and merges; the author confirms main has the
// change. Done when main's tree shows it. Starts at /app as Ada (approver),
// with task 5's merge request open; when task 5 did not leave one, the same
// change is opened through the API first.

async function mainText(page: Page): Promise<string> {
  return (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
}

async function openMergeRequest(org: WalkOrg, repoId: string): Promise<boolean> {
  const listed = await (await org.api.get(`/api/repos/${repoId}/merge-requests`, { headers: org.headers })).json() as { items?: Array<{ status: string }> } | Array<{ status: string }>;
  if ((Array.isArray(listed) ? listed : listed.items ?? []).some((item) => item.status === 'open')) return false;
  const branch = await org.api.post(`/api/repos/${repoId}/branches`, { headers: org.headers, data: { name: 'change/capital-only', fromBranch: 'main' } });
  expect(branch.ok(), await branch.text()).toBeTruthy();
  await org.api.put(`/api/repos/${repoId}/contents/${PROMPT_PATH}`, { headers: org.headers, params: { ref: 'change/capital-only' }, data: { path: PROMPT_PATH, content: PROMPT_AFTER } });
  const commit = await org.api.post(`/api/repos/${repoId}/commits`, { headers: org.headers, data: { ref: 'change/capital-only', message: 'Ask for the capital city only' } });
  expect(commit.ok(), await commit.text()).toBeTruthy();
  const { oid } = (await commit.json()) as { oid: string };
  const created = await org.api.post(`/api/repos/${repoId}/merge-requests`, { headers: org.headers, data: { title: 'Ask for the capital city only', sourceBranch: 'change/capital-only', targetBranch: 'main', sourceCommitOid: oid } });
  expect(created.ok(), await created.text()).toBeTruthy();
  return true;
}

test('task 6: a reviewer approves and merges; the author confirms main', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('baseURL is required');
  const walk = new Walk(6, 'Reviewer approves and merges; author confirms main');
  walk.watch(page);
  const org = await walkOrg(baseURL);
  const repo = await agentsRepository(org);
  if (await openMergeRequest(org, repo.id)) walk.viaApi('precondition: task 5 left no open merge request, so the same change was opened through the API');
  const ada = await member(org, 'Ada Approver', 'ada@acme.test', 'approver');
  walk.viaApi('precondition: Ada Approver, a member with the approver role');
  try {
    await signIn(page, ada);
    walk.step('sign in as Ada (reviewer), open /app');
    await page.goto('/app');
    const inbox = await mainText(page);
    if (!/merge request/i.test(inbox)) walk.note('the control plane does not mention the merge request waiting for Ada');
    await sidebar(page, walk, 'Repositories', 'Merge requests');
    await walk.scan(page, 'merge requests list');
    const listText = await mainText(page);
    const mrLink = page.getByRole('main').getByRole('row').filter({ hasText: /capital city only/i }).first();
    if (!(await appears(mrLink, 5_000))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'dead-end', where: '/app/merge-requests',
        what: `The reviewer's merge request list does not show the open request: ${listText.slice(0, 240)}`,
        why: 'The reviewer cannot find what to review.', direction: 'List open merge requests across repositories.',
      });
      walk.fail('reviewer cannot find the merge request');
      return;
    }
    if (!(await rowReachableByKeyboard(mrLink))) {
      await walk.finding(page, {
        severity: 'major', kind: 'accessibility', where: '/app/merge-requests (and other DataTable lists: /app/eval, /app/eval/suites)',
        what: 'List rows open their item on mouse click only: the row has no tabindex, and the title is plain text, not a link; axe does not flag it.',
        why: 'Keyboard and screen-reader users cannot open a merge request (or an eval run, or a suite) from its list at all.',
        direction: 'Make the title cell a link (or the row focusable with Enter to open).',
      });
    }
    await click(walk, mrLink, 'the merge request row');
    await page.waitForURL(/\/app\/merge-requests\/[0-9a-f-]+$/);
    await page.getByTestId('approval-progress').waitFor();
    const diff = page.getByRole('region', { name: `Changes to ${PROMPT_PATH}` });
    if (await appears(diff, 15_000) && (await diff.innerText()).includes(PROMPT_AFTER)) {
      walk.note(`the reviewer sees the change before approving: ${(await diff.innerText()).replace(/\s+/g, ' ').slice(0, 300)}`);
    } else {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/merge-requests/:id (reviewer)',
        what: `The reviewer is asked to approve without being shown the change: ${(await mainText(page)).slice(0, 200)}`,
        why: 'Code review without a diff is only a formality.', direction: 'Show the changed files as a line diff against the target branch.',
      });
    }
    await fill(walk, page.getByLabel('Review comment'), 'Looks right.', 'Review comment');
    await click(walk, page.getByRole('button', { name: 'Approve', exact: true }), 'Approve');
    await appears(page.getByTestId('approval-progress').getByText(/^1 of 1/), 10_000);
    walk.note(`after approval: ${(await page.getByTestId('approval-progress').innerText()).trim()}`);
    await walk.scan(page, 'merge request approved');

    // The reviewer merges, as the task asks.
    const merge = page.getByRole('button', { name: /^Merge into/ });
    let mergedBy = 'reviewer';
    if (await merge.isEnabled()) {
      await click(walk, merge, 'Merge into main (reviewer)');
    } else {
      walk.note('the reviewer may not merge: "Merge into main" stays disabled for Ada');
      mergedBy = 'author';
    }
    const merged = page.getByRole('status').filter({ hasText: /Merged into/ });
    if (mergedBy === 'reviewer' && !(await appears(merged, 10_000))) {
      const errors = (await page.getByRole('alert').allInnerTexts()).join(' | ');
      walk.note(`the reviewer's merge did not complete: ${errors || 'no message'}`);
      mergedBy = 'author';
    }

    // The author confirms main.
    await signIn(page, org.admin);
    walk.step('sign in as Dana (author), open /app');
    await page.goto('/app');
    if (mergedBy === 'author') {
      await sidebar(page, walk, 'Repositories', 'Merge requests');
      await click(walk, page.getByRole('main').getByRole('row').filter({ hasText: /capital city only/i }).first(), 'the merge request row');
      await page.getByTestId('approval-progress').waitFor();
      await click(walk, page.getByRole('button', { name: /^Merge into/ }), 'Merge into main (author)');
      await appears(page.getByRole('status').filter({ hasText: /Merged into/ }), 10_000);
    }
    walk.note(`merged by the ${mergedBy}`);
    await sidebar(page, walk, 'Repositories', 'Repositories');
    await click(walk, page.getByRole('link', { name: 'agents' }).first(), 'agents repository');
    await page.getByRole('tab', { name: 'Tree' }).waitFor();
    const branchShown = await mainText(page);
    walk.note(`repository opens on: ${/branch[^.]{0,60}/i.exec(branchShown)?.[0] ?? 'no branch named'}`);
    await click(walk, page.getByText(PROMPT_PATH).first(), PROMPT_PATH);
    if (await appears(page.getByText(PROMPT_AFTER), 10_000)) {
      walk.note('main\'s tree shows the merged prompt');
    } else {
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/app/repos/:id, Tree tab',
        what: `After the merge, main's ${PROMPT_PATH} does not show the change.`,
        why: 'The author cannot confirm the merge.', direction: 'Show main after a merge.',
      });
      walk.fail('main does not show the change');
    }
    await walk.scan(page, 'repository after merge');
    // Did the agent change? The capability never reads this file.
    walk.note('the City namer capability still runs its own manifest prompt; nothing links the merged file to it (see task 5)');
  } finally {
    await org.api.dispose();
    walk.save();
  }
});
