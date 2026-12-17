'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, GitMerge, ShieldCheck, MessageSquareWarning } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { useMemberName } from '@/hooks/use-member-name';
import { orgApi, repoApi } from '@/lib/api';
import { mergeReadiness, mergeRequestErrorMessage, type MergeReadiness } from '@/lib/repo-workflow';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill } from '@/components/brand/status-pill';
import { HashChip } from '@/components/brand/hash-chip';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { QueryError } from '@/components/brand/query-error';
import { MergeRequestDiff } from '@/components/repos/merge-request-diff';
import { capabilityBindingApi } from '@/lib/capability-binding-api';
import { syncPreviewLines } from '@/lib/capability-binding';

/** Why the merge button is disabled, in words; null when the reviews allow the merge. */
function blockerText(readiness: MergeReadiness): string | null {
  switch (readiness.blocker) {
    case 'not-open':
      return 'This merge request is no longer open.';
    case 'changes-requested':
      return `${readiness.objections} approver(s) requested changes; they must approve before this merges.`;
    case 'insufficient-approvals':
      return `Needs ${readiness.required - readiness.approvals} more approval(s) from an approver or admin other than the author.`;
    case null:
      return null;
  }
}

export default function MergeRequestDetail() {
  const session = useRequireSession();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const qc = useQueryClient();
  const [comment, setComment] = useState('');

  const mr = useQuery({
    queryKey: ['mr-detail', id],
    queryFn: () => repoApi.getMR(id),
    enabled: Boolean(session && id),
  });
  const repositoryId = mr.data?.mr.repositoryId;
  const repository = useQuery({
    queryKey: ['repo', repositoryId],
    queryFn: () => repoApi.get(repositoryId ?? ''),
    enabled: Boolean(session && repositoryId),
  });
  // Only votes from current approvers and admins count, so the progress needs everyone's role now.
  const members = useQuery({
    queryKey: ['org-members', session?.orgId],
    queryFn: () => orgApi.members(session?.orgId ?? ''),
    enabled: Boolean(session?.orgId),
  });
  const authorName = useMemberName(mr.data?.mr.authorId);
  // What merging does to capabilities bound to files of the target: new versions, or why it cannot merge.
  const capabilitySync = useQuery({
    queryKey: ['mr-capability-sync', id],
    queryFn: () => capabilityBindingApi.previewMerge(id),
    enabled: Boolean(session && id && mr.data?.mr.status === 'open'),
  });

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['mr-detail', id] }),
      qc.invalidateQueries({ queryKey: ['mr', repositoryId] }),
      qc.invalidateQueries({ queryKey: ['branches', repositoryId] }),
      qc.invalidateQueries({ queryKey: ['mr-diff', id] }),
      qc.invalidateQueries({ queryKey: ['mr-capability-sync', id] }),
    ]);

  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'request_changes') =>
      repoApi.decideMR(id, decision, comment.trim() === '' ? undefined : comment),
    onSuccess: () => setComment(''),
    onSettled: refresh,
  });
  // The server merges the reviewed source commit when no commit is named.
  const merge = useMutation({ mutationFn: () => repoApi.mergeMR(id), onSettled: refresh });

  if (!session) return null;
  if (mr.isError) return <QueryError message={mr.error} onRetry={() => void mr.refetch()} />;
  if (mr.isLoading) return <div className="text-text-muted text-sm">Loading…</div>;
  if (!mr.data) return <div className="text-text-muted text-sm">Merge request not found.</div>;

  const detail = mr.data;
  const m = detail.mr;
  const status = m.status;
  const isAuthor = m.authorId === session.userId;
  const roles = new Map((members.data ?? []).map((member) => [member.userId, member.role]));
  const readiness = repository.data
    ? mergeReadiness(m, detail.approvals, repository.data.minApprovers, (userId) => roles.get(userId) ?? null)
    : null;
  const blocked = readiness ? blockerText(readiness) : null;
  const syncLines = capabilitySync.data ? syncPreviewLines(capabilitySync.data) : [];
  const syncBlocked = syncLines.some((line) => line.tone === 'blocked');
  const canMerge = Boolean(readiness && members.data && readiness.blocker === null && !syncBlocked);

  return (
    <div className="space-y-6">
      <div>
        <Link
          href={`/app/repos/${m.repositoryId}`}
          className="inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-text-default"
        >
          <ArrowLeft className="h-3 w-3" />Repository
        </Link>
        <PageHeader
          eyebrow={`Merge request #${m.number}`}
          title={m.title}
          subtitle={`${m.sourceBranch} → ${m.targetBranch} · by ${authorName}`}
          actions={
            <StatusPill
              kind={status === 'open' ? 'review' : status === 'merged' ? 'active' : 'rolled-back'}
              label={status === 'open' ? 'Open' : status === 'merged' ? 'Merged' : 'Closed'}
            />
          }
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Surface className="lg:col-span-2">
          <SurfaceHeader title="Description" />
          {m.description ? (
            <p className="whitespace-pre-wrap text-sm text-text-default">{m.description}</p>
          ) : (
            <p className="text-text-muted text-sm">No description provided.</p>
          )}

          <SurfaceHeader title="Inline comments" className="mt-6" />
          {detail.comments.length === 0 ? (
            <p className="text-text-muted text-sm">No comments yet.</p>
          ) : (
            <ul className="space-y-3">
              {detail.comments.map((c) => (
                <li key={c.id} className="rounded-lg border border-border-subtle bg-surface-2/40 p-3">
                  <div className="text-xs text-text-subtle">
                    {c.authorId} · {new Date(c.createdAt).toLocaleString()}
                    {c.path ? <span className="ml-2 font-mono">[{c.path}]</span> : null}
                  </div>
                  <div className="mt-1 text-sm text-text-default whitespace-pre-wrap">{c.body}</div>
                </li>
              ))}
            </ul>
          )}
        </Surface>

        <Surface>
          <SurfaceHeader title="Merge" description={`Fast-forwards ${m.targetBranch} to the reviewed source commit.`} />
          {repository.isError ? (
            <QueryError message={repository.error} onRetry={() => void repository.refetch()} />
          ) : members.isError ? (
            <QueryError message={members.error} onRetry={() => void members.refetch()} />
          ) : readiness ? (
            <div className="space-y-2">
              <p className="text-sm text-text-default" data-testid="approval-progress">
                {readiness.approvals} of {readiness.required} required approval{readiness.required === 1 ? '' : 's'}
              </p>
              {repository.data?.requireSignedReleases ? (
                <p className="text-xs text-text-muted">This repository requires the source commit to be signed.</p>
              ) : null}
              {blocked ? <p className="text-xs text-text-muted">{blocked}</p> : null}
              {capabilitySync.isError ? (
                <QueryError message={capabilitySync.error} onRetry={() => void capabilitySync.refetch()} />
              ) : syncLines.length > 0 ? (
                <ul className="space-y-1" aria-label="Capabilities this merge changes" data-testid="capability-sync">
                  {syncLines.map((line) => (
                    <li key={line.text} className={line.tone === 'blocked' ? 'text-xs text-destructive' : 'text-xs text-text-default'}>
                      {line.text}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : (
            <p className="text-text-muted text-sm">Loading review rules…</p>
          )}
          {status === 'merged' ? (
            <p role="status" className="mt-3 text-sm text-success">
              Merged into {m.targetBranch}
              {m.mergeCommitOid ? ` at ${m.mergeCommitOid.slice(0, 12)}` : ''}.
            </p>
          ) : (
            <Button className="mt-3" onClick={() => merge.mutate()} disabled={!canMerge || merge.isPending}>
              <GitMerge className="mr-1.5 h-3.5 w-3.5" />
              Merge into {m.targetBranch}
            </Button>
          )}
          {merge.isError ? (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {mergeRequestErrorMessage(merge.error, 'The merge request could not be merged.')}
            </p>
          ) : null}

          <SurfaceHeader
            title="Your decision"
            className="mt-6"
            description={
              isAuthor
                ? 'You opened this merge request; an approver or admin other than you must review it.'
                : 'Approval must come from a different user than the author.'
            }
          />
          <label htmlFor="mr-decision-comment" className="sr-only">
            Review comment
          </label>
          <Textarea
            id="mr-decision-comment"
            placeholder="Optional comment…"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={4}
            disabled={status !== 'open'}
          />
          <div className="mt-3 flex gap-2">
            <Button
              onClick={() => decide.mutate('approve')}
              disabled={status !== 'open' || isAuthor || decide.isPending}
              className="bg-success/20 text-success hover:bg-success/30"
            >
              <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />Approve
            </Button>
            <Button
              variant="outline"
              onClick={() => decide.mutate('request_changes')}
              disabled={status !== 'open' || isAuthor || decide.isPending}
            >
              <MessageSquareWarning className="mr-1.5 h-3.5 w-3.5" />Request changes
            </Button>
          </div>
          {decide.isError ? (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {mergeRequestErrorMessage(decide.error, 'Your decision could not be recorded.')}
            </p>
          ) : null}

          <SurfaceHeader title="Approvals" className="mt-6" />
          {detail.approvals.length === 0 ? (
            <p className="text-text-muted text-sm">No decisions recorded.</p>
          ) : (
            <ul className="space-y-2">
              {detail.approvals.map((a) => (
                <li key={`${a.userId}-${a.createdAt}`} className="flex items-center gap-2">
                  <StatusPill kind={a.decision === 'approve' ? 'approved' : 'rejected'} label={a.decision === 'approve' ? 'Approved' : 'Changes requested'} />
                  <span className="text-xs text-text-muted">{a.userId}</span>
                  {roles.size > 0 && !['approver', 'admin'].includes(roles.get(a.userId) ?? '') ? (
                    <span className="text-xs text-text-subtle">(does not count: not an approver or admin)</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          <SurfaceHeader title="Source commit" className="mt-6" />
          <HashChip hash={m.sourceCommitOid} length={32} />
        </Surface>
      </div>

      <MergeRequestDiff mergeRequestId={m.id} targetBranch={m.targetBranch} />
    </div>
  );
}
