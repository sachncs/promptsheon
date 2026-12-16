'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { GitMerge, ArrowRight } from 'lucide-react';
import { repoApi, type MergeRequest } from '@/lib/api';
import { useActiveWorkspace } from '@/lib/active-workspace';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';

interface MergeRequestRow extends MergeRequest {
  repoId?: string;
  repoName?: string;
}

export default function MergeRequestsIndex() {
  const session = useRequireSession();
  const router = useRouter();

  const { workspaces, workspace: activeWorkspace } = useActiveWorkspace();
  const wsId = activeWorkspace?.id;

  const repos = useQuery({
    queryKey: ['repos-for-mrs', wsId],
    queryFn: () => (wsId ? repoApi.list(wsId) : Promise.resolve([] as Array<{ id: string; name: string }>)),
    enabled: Boolean(wsId),
  });

  const allMrs = useQuery({
    queryKey: ['merge-requests-all', (repos.data ?? []).map((r: { id: string }) => r.id).join(',')],
    queryFn: async (): Promise<MergeRequestRow[]> => {
      const byRepository = await Promise.all((repos.data ?? []).map(async (r: { id: string; name: string }) => {
          const mrs = await repoApi.listMRs(r.id);
          return mrs.map((m): MergeRequestRow => ({ ...m, repoId: r.id, repoName: r.name }));
        }));
      return byRepository.flat();
    },
    enabled: (repos.data ?? []).length > 0,
  });

  if (!session) return null;
  if (workspaces.isError) return <QueryError message={workspaces.error} onRetry={() => void workspaces.refetch()} />;
  if (repos.isError) return <QueryError message={repos.error} onRetry={() => void repos.refetch()} />;
  if (allMrs.isError) return <QueryError message={allMrs.error} onRetry={() => void allMrs.refetch()} />;

  const rows = allMrs.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Repositories"
        title="Merge requests"
        subtitle="Cross-repo queue of open MRs awaiting review or merge. Maker-checker enforcement on approvals."
      />

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="All merge requests"
          description={`${rows.length} across ${(repos.data ?? []).length} repository(s)`}
        />
        {rows.length === 0 ? (
          <EmptyState
            icon={GitMerge}
            title="No merge requests yet"
            description="Open an MR from a repository to populate this list."
            action={
              <Link href="/app/repos">
                <Button variant="outline">Open repositories</Button>
              </Link>
            }
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => { router.push(`/app/merge-requests/${r.id}`); }}
            columns={[
              {
                key: 'title',
                header: 'Title',
                render: (r) => (
                  <div>
                    {/* The link is the row's keyboard and screen-reader way in; the row click is a mouse shortcut to it. */}
                    <Link
                      href={`/app/merge-requests/${r.id}`}
                      className="font-medium text-text-strong underline-offset-2 hover:underline focus-visible:underline"
                    >
                      {r.title}
                    </Link>
                    {r.repoName ? <div className="text-xs text-text-subtle">{r.repoName}</div> : null}
                  </div>
                ),
              },
              {
                key: 'branches',
                header: 'Branches',
                render: (r) => (
                  <span className="font-mono text-xs text-text-muted">
                    {r.sourceBranch} <ArrowRight className="mx-1 inline size-3" /> {r.targetBranch}
                  </span>
                ),
              },
              {
                key: 'status',
                header: 'Status',
                render: (r) => {
                  const status = r.status;
                  const tone = status === 'merged' ? 'bg-success/15 text-success' : status === 'closed' ? 'bg-destructive/15 text-destructive' : 'bg-info/15 text-info';
                  return <Badge className={tone}>{status}</Badge>;
                },
              },
              {
                key: 'author',
                header: 'Author',
                render: (r) => <span className="font-mono text-xs">{r.authorId.slice(0, 12)}…</span>,
              },
              {
                key: 'updated',
                header: 'Updated',
                render: (r) => new Date(r.updatedAt).toLocaleString(),
              },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
