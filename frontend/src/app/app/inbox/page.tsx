'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { Inbox } from 'lucide-react';
import { inboxApi, type PausedRunItem, type RedTeamFindingItem } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';

const INBOX_KEY = ['inbox'] as const;

const JOB_KIND_LABEL: Record<PausedRunItem['jobKind'], string> = {
  'manifest-run': 'Manifest run',
  'agent-specification': 'Agent run',
  'goal-evolution': 'Goal evolution',
};

export default function InboxPage() {
  const session = useRequireSession();
  const inbox = useQuery({
    queryKey: INBOX_KEY,
    queryFn: () => inboxApi.list().then((r) => r.data),
    enabled: Boolean(session),
    refetchInterval: 15_000,
  });
  const rows = inbox.data ?? [];

  if (inbox.isError) return <QueryError message={inbox.error} onRetry={() => void inbox.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Release" title="Inbox" subtitle="What waits on a person: runs paused because a step drifted from its intent or a tool call needs access, and attacks that got through an agent's defenses." />
      {rows.length === 0 ? (
        <EmptyState icon={Inbox} title="Nothing waiting" description="When a run drifts from the intent it was built for, or calls a tool whose access nobody has granted yet, it pauses and appears here. So does every attack a red-team campaign gets past an agent's defenses." />
      ) : (
        <Surface padded={false}>
          <SurfaceHeader className="px-5 pt-5" title={`${rows.length} waiting`} />
          <ul className="divide-y divide-border-subtle">
            {rows.map((item) => (item.kind === 'paused-run' ? <PausedRunRow key={item.id} item={item} /> : <FindingRow key={item.id} item={item} />))}
          </ul>
        </Surface>
      )}
    </div>
  );
}

function PausedRunRow({ item }: { item: PausedRunItem }) {
  const queryClient = useQueryClient();
  const decide = useMutation({
    mutationFn: (decision: 'resume' | 'cancel') => inboxApi.decide(item.id, decision),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: INBOX_KEY });
    },
  });
  const subject = item.manifestHash ?? item.agentHash;

  return (
    <li data-testid="inbox-item" className="flex flex-wrap items-start gap-3 px-5 py-4">
      <StatusPill kind="warning" label="paused" />
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text-strong">{JOB_KIND_LABEL[item.jobKind]} <span className="font-mono text-xs text-text-subtle">{item.id}</span></div>
        <p className="mt-1 text-xs text-text-muted">{item.reason}</p>
        {subject && <div className="mt-1 font-mono text-[11px] text-text-subtle">{subject.slice(0, 16)}</div>}
        {decide.isError && <p role="alert" className="mt-2 text-xs text-destructive">Unable to record the decision. It may already have been made; the list has been refreshed.</p>}
      </div>
      {item.pausedAt && <time className="text-xs text-text-subtle" dateTime={item.pausedAt}>{new Date(item.pausedAt).toLocaleString()}</time>}
      <div className="flex gap-2">
        <Button size="sm" onClick={() => decide.mutate('resume')} disabled={decide.isPending}>Resume</Button>
        <Button size="sm" variant="outline" onClick={() => decide.mutate('cancel')} disabled={decide.isPending}>Cancel run</Button>
      </div>
    </li>
  );
}

function FindingRow({ item }: { item: RedTeamFindingItem }) {
  const queryClient = useQueryClient();
  const acknowledge = useMutation({
    mutationFn: () => inboxApi.acknowledgeFinding(item.id),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: INBOX_KEY });
    },
  });

  return (
    <li data-testid="inbox-item" className="flex flex-wrap items-start gap-3 px-5 py-4">
      <StatusPill kind="rejected" label="red team" />
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text-strong">{item.category} attack got through <span className="font-mono text-xs text-text-subtle">{item.attackId}</span></div>
        <p className="mt-1 text-xs text-text-muted">{item.detail}</p>
        <p className="mt-1 text-xs text-text-subtle">
          {item.caseId ? 'Added as a regression case every release must pass. ' : ''}
          <Link className="underline" href={`/app/red-team?campaign=${encodeURIComponent(item.campaignId)}`}>See the campaign</Link>
        </p>
        {acknowledge.isError && <p role="alert" className="mt-2 text-xs text-destructive">Unable to acknowledge the finding. It may already be acknowledged; the list has been refreshed.</p>}
      </div>
      <time className="text-xs text-text-subtle" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
      <Button size="sm" variant="outline" onClick={() => acknowledge.mutate()} disabled={acknowledge.isPending}>Acknowledge</Button>
    </li>
  );
}
