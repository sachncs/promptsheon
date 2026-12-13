// Proves the repository page's reading of the server's branch protection, branch-name and merge
// rules, and the save-through-a-merge-request flow. Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OrgRole } from '@promptsheon/shared';
import { BranchNameSchema } from '@promptsheon/shared/validation';
import {
  branchProtection,
  commitMessageFor,
  mergeReadiness,
  mergeRequestErrorMessage,
  proposeChange,
  proposeChangeFormSchema,
  proposeFailureMessage,
  suggestBranchName,
  type ProposeChangeApi,
} from './repo-workflow.ts';

const repository = { defaultBranch: 'main', minApprovers: 1, requireSignedReleases: false };

describe('branchProtection', () => {
  it('protects the default branch while approvals are required', () => {
    assert.deepEqual(branchProtection(repository, 'main', []), { movesOnlyByMerge: true, reasons: ['approvals-required'] });
  });

  it('protects a flagged branch, and names every reason', () => {
    const strict = { ...repository, minApprovers: 2, requireSignedReleases: true };
    assert.deepEqual(branchProtection(strict, 'release', [{ name: 'release', isProtected: true }]), {
      movesOnlyByMerge: true,
      reasons: ['approvals-required', 'signed-releases-required'],
    });
  });

  it('leaves other branches, and every branch of a repository without gates, open to commits', () => {
    assert.equal(branchProtection(repository, 'feature', [{ name: 'feature', isProtected: false }]).movesOnlyByMerge, false);
    assert.equal(branchProtection({ ...repository, minApprovers: 0 }, 'main', []).movesOnlyByMerge, false);
  });
});

describe('branch names', () => {
  it('accepts what the server accepts and refuses the rest', () => {
    assert.equal(BranchNameSchema.safeParse('change/prompts-main').success, true);
    assert.equal(BranchNameSchema.safeParse('has space').success, false);
    assert.equal(BranchNameSchema.safeParse('').success, false);
    assert.equal(BranchNameSchema.safeParse('a'.repeat(121)).success, false);
  });

  it('suggests a valid name from the path that no branch has', () => {
    assert.equal(suggestBranchName('prompts/main.md', ['main']), 'change/prompts-main');
    assert.equal(suggestBranchName('prompts/main.md', ['change/prompts-main', 'change/prompts-main-2']), 'change/prompts-main-3');
    assert.equal(suggestBranchName('  ', []), 'change/update');
    assert.equal(BranchNameSchema.safeParse(suggestBranchName('weird name (v2)!.txt', [])).success, true);
  });

  it('refuses a branch name that already exists on the protected-branch form', () => {
    const schema = proposeChangeFormSchema(new Set(['main', 'taken']));
    const values = { path: 'a.md', content: '', message: '' };
    assert.equal(schema.safeParse({ ...values, newBranch: 'taken' }).success, false);
    assert.equal(schema.safeParse({ ...values, newBranch: 'fresh' }).success, true);
  });

  it('defaults the commit message to the path', () => {
    assert.equal(commitMessageFor({ path: ' a.md ', message: '  ' }), 'Update a.md');
    assert.equal(commitMessageFor({ path: 'a.md', message: 'Tighten tone' }), 'Tighten tone');
  });
});

function fakeApi(failAt?: keyof ProposeChangeApi): { api: ProposeChangeApi; calls: string[] } {
  const calls: string[] = [];
  const step = <T>(name: keyof ProposeChangeApi, value: T): Promise<T> => {
    calls.push(name);
    return name === failAt ? Promise.reject(new Error(`${name} refused`)) : Promise.resolve(value);
  };
  return {
    calls,
    api: {
      createBranch: (input) => step('createBranch', { name: input.name }),
      putFile: () => step('putFile', {}),
      commit: () => step('commit', { oid: 'c'.repeat(64) }),
      openMergeRequest: () => step('openMergeRequest', { id: 'mr-1', number: 1 }),
    },
  };
}

const change = { targetBranch: 'main', newBranch: 'change/a', path: 'a.md', content: 'x', message: 'Add a' };

describe('proposeChange', () => {
  it('creates the branch, stages, commits and opens the merge request, in order', async () => {
    const { api, calls } = fakeApi();
    const outcome = await proposeChange(api, change);
    assert.deepEqual(calls, ['createBranch', 'putFile', 'commit', 'openMergeRequest']);
    assert.deepEqual(outcome, { kind: 'opened', branch: 'change/a', commitOid: 'c'.repeat(64), mergeRequest: { id: 'mr-1', number: 1 } });
  });

  it('stops at the failed step and reports what was already created', async () => {
    const created = await proposeChange(fakeApi('createBranch').api, change);
    assert.equal(created.kind === 'failed' && created.step, 'create-branch');
    assert.equal(created.kind === 'failed' && created.branch, null);

    const committed = await proposeChange(fakeApi('commit').api, change);
    assert.ok(committed.kind === 'failed');
    assert.equal(committed.step, 'commit');
    assert.equal(committed.branch, 'change/a');
    assert.equal(committed.commitOid, null);
    assert.match(proposeFailureMessage(committed, 'main', 'boom'), /change\/a was created.*commit failed: boom/);

    const unopened = await proposeChange(fakeApi('openMergeRequest').api, change);
    assert.ok(unopened.kind === 'failed');
    assert.equal(unopened.commitOid, 'c'.repeat(64));
    assert.match(proposeFailureMessage(unopened, 'main', 'boom'), /committed on branch change\/a/);
  });
});

describe('mergeReadiness', () => {
  const roles = new Map<string, OrgRole>([['author', 'admin'], ['ann', 'approver'], ['ed', 'editor'], ['adm', 'admin']]);
  const roleOf = (id: string) => roles.get(id) ?? null;
  const open = { authorId: 'author', status: 'open' as const };

  it('counts approvals only from current approvers and admins other than the author', () => {
    const votes = [
      { userId: 'author', decision: 'approve' as const },
      { userId: 'ed', decision: 'approve' as const },
      { userId: 'gone', decision: 'approve' as const },
    ];
    assert.deepEqual(mergeReadiness(open, votes, 1, roleOf), { approvals: 0, required: 1, objections: 0, blocker: 'insufficient-approvals' });
    assert.equal(mergeReadiness(open, [...votes, { userId: 'ann', decision: 'approve' }], 1, roleOf).blocker, null);
  });

  it('is blocked by a counting objection whatever the approvals, but not by an editor’s', () => {
    const votes = [{ userId: 'ann', decision: 'approve' as const }, { userId: 'adm', decision: 'request_changes' as const }];
    assert.equal(mergeReadiness(open, votes, 1, roleOf).blocker, 'changes-requested');
    assert.equal(mergeReadiness(open, [votes[0]!, { userId: 'ed', decision: 'request_changes' }], 1, roleOf).blocker, null);
  });

  it('is never ready once the request is not open', () => {
    assert.equal(mergeReadiness({ ...open, status: 'merged' }, [], 0, roleOf).blocker, 'not-open');
  });
});

describe('mergeRequestErrorMessage', () => {
  it('explains a known refusal and keeps the server detail', () => {
    const message = mergeRequestErrorMessage({ code: 'NOT_FAST_FORWARD', message: 'moved' }, 'fallback');
    assert.match(message, /^The target branch has moved past/);
    assert.match(message, /\(moved\)$/);
  });

  it('falls back to the server message, then to the fallback', () => {
    assert.equal(mergeRequestErrorMessage({ code: 'OTHER', message: 'nope' }, 'fallback'), 'nope');
    assert.equal(mergeRequestErrorMessage(null, 'fallback'), 'fallback');
  });
});
