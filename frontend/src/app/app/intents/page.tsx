'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lightbulb } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { intentApi } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { useActiveWorkspace } from '@/lib/active-workspace';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { intentStatusOf } from '@/components/intent/intent-status';

/** Matches the server's limit on a request. */
const MAX_REQUEST_CHARS = 20_000;

export default function IntentsPage() {
  const session = useRequireSession();
  const router = useRouter();
  const qc = useQueryClient();
  const { workspaces, workspace } = useActiveWorkspace({ enabled: Boolean(session) });
  const [request, setRequest] = useState('');

  const intents = useQuery({
    queryKey: ['intents', workspace?.id],
    queryFn: () => (workspace ? intentApi.list(workspace.id) : []),
    enabled: Boolean(workspace),
  });

  const create = useMutation({
    mutationFn: () => {
      if (!workspace) throw new Error('No active workspace');
      return intentApi.create(workspace.id, request);
    },
    onSuccess: (intent) => {
      void qc.invalidateQueries({ queryKey: ['intents'] });
      router.push(`/app/intents/${intent.id}`);
    },
  });

  if (!session) return null;
  if (workspaces.isError) return <QueryError message={workspaces.error} onRetry={() => void workspaces.refetch()} />;
  if (intents.isError) return <QueryError message={intents.error} onRetry={() => void intents.refetch()} />;
  const rows = intents.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Build"
        title="Intents"
        subtitle="Say what you want an agent to do. Promptsheon restates it, asks only what would change the build, and shows examples for you to accept before anything is built."
      />
      <Surface>
        <SurfaceHeader title="Describe the agent you want" description={workspace ? `In workspace ${workspace.name ?? workspace.id.slice(0, 8)}` : 'Create a workspace first.'} />
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <Label htmlFor="intent-request">Request</Label>
          <Textarea
            id="intent-request"
            value={request}
            onChange={(event) => setRequest(event.target.value)}
            maxLength={MAX_REQUEST_CHARS}
            rows={5}
            placeholder="For example: an agent that sorts incoming support emails into billing, bug report or other, without replying to customers."
          />
          {create.isError ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(create.error)}</p> : null}
          <Button type="submit" disabled={!workspace || !request.trim() || create.isPending}>
            {create.isPending ? 'Working out what you mean…' : 'Draft intent'}
          </Button>
        </form>
      </Surface>
      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Intents in this workspace" description={`${rows.length} intent${rows.length === 1 ? '' : 's'}`} />
        {intents.isPending && workspace ? (
          <p className="px-5 pb-5 text-sm text-text-muted">Loading intents…</p>
        ) : rows.length === 0 ? (
          <EmptyState className="m-5 border-0 bg-transparent p-10 shadow-none" icon={Lightbulb} title="No intents yet" description="Describe an agent above to start." />
        ) : (
          <ul className="divide-y divide-border-subtle">
            {rows.map((intent) => {
              const status = intentStatusOf(intent);
              return (
                <li key={intent.id}>
                  <Link href={`/app/intents/${intent.id}`} className="block space-y-1 px-5 py-3 hover:bg-surface-2">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="line-clamp-1 font-medium text-text-strong">{intent.head.spec.goal}</span>
                      <span className={status.className}>{status.label}</span>
                    </div>
                    <p className="line-clamp-1 text-xs text-text-muted">{intent.request}</p>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </Surface>
    </div>
  );
}
