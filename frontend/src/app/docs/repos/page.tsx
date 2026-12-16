import { DocPage, DocNext, DocCurl, DocHashSample } from '@/components/brand/doc-page';

export const metadata = {
  title: 'Repositories · Promptsheon',
};

export default function ReposPage() {
  return (
    <DocPage
      title="Repositories"
      subtitle="One repository per workspace. Each holds files, branches, tags, commits, and merge requests — content-addressed throughout."
    >
      <h2>Concepts</h2>
      <ul>
        <li><strong>Branch</strong> — a movable pointer to a head commit, with its own staged files. A new branch starts
          with its head commit&apos;s files.</li>
        <li><strong>Tag</strong> — a frozen pointer. Releases are tagged.</li>
        <li><strong>Commit</strong> — content-addressed; oid = sha256(tree + parents + author + timestamp + message).</li>
        <li><strong>Merge request</strong> — lands exactly its reviewed source commit as a fast-forward of the target. Only
          votes of current approvers and admins count; one of them requesting changes blocks; the author&apos;s vote never counts.
          The target branch then carries the merged commit&apos;s files. A merge into an unprotected branch that has staged,
          uncommitted files is refused (<code>409 TARGET_HAS_UNCOMMITTED_CHANGES</code>) rather than dropping them.
          Its diff (<code>GET /api/merge-requests/:id/diff</code>, readable by any member) lists each file the source commit
          adds, modifies or deletes against the target&apos;s head, with unified hunks; once merged, against the head the target
          had before the merge. Binary files and files over 256 KiB are listed without hunks, at most 300 files are listed,
          and a request merged before bases were recorded answers <code>409 MERGE_BASE_UNAVAILABLE</code>.</li>
        <li><strong>Protected branch</strong> — the default branch, or one flagged protected. While a repository requires approvals
          or signed releases, it moves only through a merge request: direct commits and staging files on it are refused
          (<code>409 PROTECTED_BRANCH</code>), so its files are always its head commit&apos;s.</li>
        <li><strong>Compile</strong> — walks the tree to produce an immutable manifest hash.</li>
      </ul>

      <h2>Open vs. closed develop</h2>
      <p>Operators sign commits with ed25519 keys uploaded to the organisation. Operators keep the private
        key off-box; the platform records detached signatures attached to commits. The verifier endpoint
        re-derives the payload and checks against the registered public key.</p>
      <DocHashSample />

      <h2>API quick tour</h2>
      <DocCurl cmd="GET /api/repos?workspaceId=…" />
      <DocCurl cmd="POST /api/repos" />
      <DocCurl cmd="POST /api/repos/:id/branches" />
      <DocCurl cmd="PUT /api/repos/:id/contents/<path>?ref=<branch>" />
      <DocCurl cmd="POST /api/repos/:id/commits" />
      <DocCurl cmd="POST /api/repos/:id/merge-requests" />
      <DocCurl cmd="GET /api/merge-requests/:id/diff" />
      <DocCurl cmd="POST /api/merge-requests/:id/decisions" />
      <DocCurl cmd="POST /api/merge-requests/:id/merge" />
      <DocCurl cmd="POST /api/commits/:oid/sign" />
      <DocCurl cmd="GET /api/commits/:oid/verify" />

      <DocNext href="/docs/evals" label="Evaluation engine" />
    </DocPage>
  );
}
