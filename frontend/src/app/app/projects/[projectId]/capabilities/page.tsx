'use client';

import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Boxes } from 'lucide-react';
import { capabilityApi, projectApi, workspaceApi } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Breadcrumb } from '@/components/brand/breadcrumb';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';

export default function ProjectCapabilitiesPage() {
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;
  const session = useRequireSession();
  const router = useRouter();

  const capabilities = useQuery({
    queryKey: ['capabilities', projectId],
    queryFn: () => capabilityApi.list(projectId!).then((r) => r.data),
    enabled: Boolean(projectId) && Boolean(session),
  });

  // The header names the project and its workspace, so a person with several projects knows which one this is.
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => projectApi.get(projectId!).then((r) => r.data),
    enabled: Boolean(projectId) && Boolean(session),
  });
  const workspaceId = project.data?.workspaceId;
  const workspace = useQuery({
    queryKey: ['workspace', workspaceId],
    queryFn: () => workspaceApi.get(workspaceId!).then((r) => r.data),
    enabled: Boolean(workspaceId) && Boolean(session),
  });

  const rows = (Array.isArray(capabilities.data) ? capabilities.data : []) as Array<{ id: string; name: string; description?: string }>;

  if (capabilities.isError) return <QueryError message={capabilities.error} onRetry={() => void capabilities.refetch()} />;
  if (project.isError) return <QueryError message={project.error} onRetry={() => void project.refetch()} />;

  const projectName = project.data?.name ?? 'Project';
  const workspaceName = workspace.data?.name ?? 'Workspace';

  return (
    <div className="space-y-6">
      <Breadcrumb
        items={[
          { label: 'Workspaces', href: '/app/workspaces' },
          ...(workspaceId ? [{ label: workspaceName, href: `/app/workspaces/${workspaceId}/projects` }] : []),
          { label: projectName },
        ]}
      />
      <PageHeader
        eyebrow={workspace.data ? `Project in ${workspace.data.name}` : 'Project'}
        title={projectName}
        subtitle="The capabilities in this project. Each one is a multi-agent DAG with versions, releases, evals, and audit history."
      />

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Capabilities" description={`${rows.length} configured`} />
        {rows.length === 0 ? (
          <EmptyState
            icon={Boxes}
            title="No capabilities in this project"
            description="Capabilities are the unit of version control here. Create one to start authoring a DAG."
            action={
              <Link href="/app/editor">
                <Button>Author capability</Button>
              </Link>
            }
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => router.push(`/app/capabilities/${r.id}`)}
            columns={[
              {
                key: 'name',
                header: 'Capability',
                render: (r) => (
                  <Link href={`/app/capabilities/${r.id}`} className="font-medium text-text-strong hover:underline">
                    {r.name}
                  </Link>
                ),
              },
              {
                key: 'description',
                header: 'Description',
                render: (r) => <span className="text-text-muted">{r.description ?? '—'}</span>,
              },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
