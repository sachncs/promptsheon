'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ShieldCheck, ShieldAlert } from 'lucide-react';
import { approvalApi, capabilityApi, evalApi, releaseApi, type ApprovalEntry, type Release } from '@/lib/api';
import { manifestDiff } from '@/lib/manifest-diff';
import { getErrorMessage } from '@/lib/errors';
import { DiffView } from '@/components/brand/diff-view';
import { useToast } from '@/components/brand/toast';
import { PromotionChecks } from '@/components/release/promotion-checks';
import { useRequireSession } from '@/hooks/use-session';
import { useMemberName } from '@/hooks/use-member-name';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { HashChip } from '@/components/brand/hash-chip';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { QueryError } from '@/components/brand/query-error';

export default function ReleaseApprovalPage() {
  const session = useRequireSession();
  const params = useParams<{ releaseId: string }>();
  const releaseId = params.releaseId;
  const qc = useQueryClient();
  const { toast } = useToast();

  const release = useQuery({
    queryKey: ['release', releaseId],
    queryFn: () => releaseApi.get(releaseId).then((r) => r.data),
    enabled: Boolean(releaseId),
    retry: false,
  });
  const approvals = useQuery({
    queryKey: ['approvals', releaseId],
    queryFn: () => approvalApi.list(releaseId).then((r) => r.data.approvals),
    enabled: Boolean(releaseId),
  });

  const capabilityId = release.data?.capabilityId;
  const capability = useQuery({
    queryKey: ['capability', capabilityId],
    queryFn: () => capabilityApi.get(capabilityId!).then((r) => r.data),
    enabled: Boolean(capabilityId),
  });
  // The capability's releases, to find the active one in this environment that the candidate would replace.
  const siblings = useQuery({
    queryKey: ['releases', 'capability', capabilityId],
    queryFn: () => releaseApi.list(capabilityId!).then((r) => r.data),
    enabled: Boolean(capabilityId),
  });
  const evaluations = useQuery({
    queryKey: ['eval-runs', 'release', releaseId],
    queryFn: () => evalApi.list(releaseId).then((r) => r.data),
    enabled: Boolean(releaseId),
  });

  const makerName = useMemberName(release.data?.createdBy || null);

  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [comment, setComment] = useState('');

  const vote = useMutation({
    mutationFn: () => {
      const trimmed = comment.trim();
      const payload: { decision: 'approve' | 'reject'; comment?: string } = { decision };
      if (trimmed) payload.comment = trimmed;
      return approvalApi.vote(releaseId, payload);
    },
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ['approvals', releaseId] });
      void qc.invalidateQueries({ queryKey: ['release', releaseId] });
      setComment('');
      toast({
        title: result.data.decision === 'approve' ? 'Approval recorded' : 'Rejection recorded',
        variant: 'success',
        description: `${result.data.distinctApprovers} counted approval(s) so far.`,
      });
    },
    onError: (err) => toast({ title: 'Vote failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const data: Release | undefined = release.data;
  const active = (siblings.data ?? []).find((other) => other.status === 'active' && other.environment === data?.environment && other.id !== data?.id) ?? null;
  const hunks = useMemo(
    () => (data && siblings.data ? manifestDiff(active?.manifest ?? null, data.manifest) : undefined),
    [active, data, siblings.data],
  );

  if (!session) return null;

  const approvalRows: ApprovalEntry[] = approvals.data ?? [];
  const seen = new Set<string>();
  const dedup = approvalRows.filter((a) => {
    const key = `${a.userId}:${a.vote}:${a.createdAt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return (
    <div className="space-y-6">
      <div>
        <Link href="/app/releases" className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default">
          <ArrowLeft className="size-3" /> Back to releases
        </Link>
      </div>

      <PageHeader
        eyebrow="Approval"
        title={data ? `${capability.data?.name ?? 'Release'} v${data.capabilityVersion}` : 'Release approval'}
        subtitle={data ? `${data.environment} · ${data.status} · created by ${makerName}` : 'Approve or reject this release.'}
        actions={
          <div className="flex items-center gap-2">
            {data?.status ? <StatusPill kind={statusKindOf(data.status)} /> : null}
            {data ? <HashChip hash={data.id} /> : null}
          </div>
        }
      />

      {release.isError ? (
        <Surface>
          <QueryError message={release.error} onRetry={() => void release.refetch()} />
        </Surface>
      ) : !data ? (
        <Surface>
          <div className="text-sm text-text-muted">{release.isLoading ? 'Loading release…' : 'No release data.'}</div>
        </Surface>
      ) : (
        <>
        <div className="grid gap-5 lg:grid-cols-3">
          <Surface className="lg:col-span-2">
            <SurfaceHeader
              title="What you are approving"
              description={
                <span>
                  <Link href={`/app/releases/${data.id}`} className="text-brand underline-offset-2 hover:underline">Open the release</Link>
                  {' · '}
                  <Link href={`/app/capabilities/${data.capabilityId}`} className="text-brand underline-offset-2 hover:underline">
                    {capability.data?.name ?? 'Open the capability'}
                  </Link>
                </span>
              }
            />
            <PromotionChecks releaseId={data.id} />
          </Surface>
          <Surface padded={false}>
            <SurfaceHeader className="px-5 pt-5" title="Evaluation" description="The product's own runs of this release's manifest." />
            {evaluations.isError ? (
              <QueryError message={evaluations.error} onRetry={() => void evaluations.refetch()} />
            ) : !evaluations.data ? (
              <div className="px-5 pb-5 text-sm text-text-muted">Loading evaluations…</div>
            ) : evaluations.data.length === 0 ? (
              <div className="px-5 pb-5 text-sm text-text-muted">This release has not been evaluated.</div>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {evaluations.data.slice(0, 5).map((run) => (
                  <li key={run.id} className="flex items-center justify-between gap-2 px-5 py-2 text-sm">
                    <Link href={`/app/eval/${run.id}`} className="text-brand underline-offset-2 hover:underline">
                      {run.passed}/{run.total} cases passed
                    </Link>
                    <span className="flex items-center gap-2 text-xs text-text-muted">
                      score {run.score.toFixed(2)}
                      <StatusPill kind={statusKindOf(run.status)} label={run.status} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Surface>
        </div>

        <Surface>
          <SurfaceHeader
            title="Change"
            description={active
              ? `This release's manifest against v${active.capabilityVersion}, active in ${active.environment}.`
              : `No release is active in ${data.environment}, so the whole manifest is new.`}
          />
          {siblings.isError ? (
            <QueryError message={siblings.error} onRetry={() => void siblings.refetch()} />
          ) : hunks === undefined ? (
            <div className="text-sm text-text-muted">Loading the change…</div>
          ) : hunks === null ? (
            <div className="text-sm text-text-muted">The change is too large to show here; compare the versions from the capability page.</div>
          ) : hunks.length === 0 ? (
            <div className="text-sm text-text-muted">The manifest is identical to the active release&apos;s.</div>
          ) : (
            <DiffView hunks={hunks} caption={active ? `Manifest changes against v${active.capabilityVersion}` : 'Manifest of this release'} className="max-h-[480px] overflow-y-auto" />
          )}
        </Surface>

        <div className="grid gap-5 lg:grid-cols-3">
          <Surface className="lg:col-span-2" padded={false}>
            <SurfaceHeader className="px-5 pt-5" title="Cast your vote" />
            <div className="space-y-3 px-5 pb-5">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDecision('approve')}
                  aria-pressed={decision === 'approve'}
                  className={`flex-1 rounded-lg border p-3 text-sm font-medium transition-colors ${
                    decision === 'approve'
                      ? 'border-success bg-success/10 text-success'
                      : 'border-border-subtle bg-surface-1 text-text-muted hover:border-border-strong'
                  }`}
                >
                  <ShieldCheck className="mx-auto mb-1 size-5" />
                  Approve
                </button>
                <button
                  type="button"
                  onClick={() => setDecision('reject')}
                  aria-pressed={decision === 'reject'}
                  className={`flex-1 rounded-lg border p-3 text-sm font-medium transition-colors ${
                    decision === 'reject'
                      ? 'border-destructive bg-destructive/10 text-destructive'
                      : 'border-border-subtle bg-surface-1 text-text-muted hover:border-border-strong'
                  }`}
                >
                  <ShieldAlert className="mx-auto mb-1 size-5" />
                  Reject
                </button>
              </div>
              <Textarea
                aria-label="Comment"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder={`Why ${decision === 'approve' ? 'approve' : 'reject'}? (optional, but recommended)`}
                className="min-h-24"
              />
              <div className="flex items-center justify-between">
                <div className="text-xs text-text-subtle">
                  The release creator cannot vote on their own release.
                </div>
                <Button onClick={() => vote.mutate()} disabled={vote.isPending}>
                  {vote.isPending ? 'Submitting…' : 'Submit vote'}
                </Button>
              </div>
              {vote.isError && (
                <div role="alert" className="text-xs text-destructive">{getErrorMessage(vote.error)}</div>
              )}
            </div>
          </Surface>

          <Surface padded={false}>
            <SurfaceHeader className="px-5 pt-5" title="Vote history" description={`${dedup.length} vote(s)`} />
            {approvals.isError ? (
              <QueryError message={approvals.error} onRetry={() => void approvals.refetch()} />
            ) : dedup.length === 0 ? (
              <div className="px-5 pb-5 text-sm text-text-muted">No votes yet.</div>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {dedup.map((a, i) => (
                  <li key={i} className="px-5 py-3 text-sm">
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Badge className={a.vote === 'approve' ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive'}>
                          {a.vote}
                        </Badge>
                        <span className="font-medium text-text-strong">{a.userId}</span>
                      </div>
                      <span className="text-xs text-text-subtle">{new Date(a.createdAt).toLocaleString()}</span>
                    </div>
                    {a.comment && <p className="mt-1 text-text-muted">{a.comment}</p>}
                  </li>
                ))}
              </ul>
            )}
          </Surface>
        </div>
        </>
      )}
    </div>
  );
}
