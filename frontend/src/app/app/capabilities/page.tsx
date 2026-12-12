'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo } from 'react';
import { Boxes, Workflow, Plus } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { projectApi, capabilityApi, versionApi, type Capability } from '@/lib/api';
import { useActiveWorkspace } from '@/lib/active-workspace';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { HashChip } from '@/components/brand/hash-chip';
import { EmptyState } from '@/components/brand/empty-state';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';

export default function CapabilitiesRegistryPage() {
  const session = useRequireSession();
  const router = useRouter();
  const { workspaces, workspace: activeWorkspace } = useActiveWorkspace();
  const projects = useQuery({
    queryKey: ['projects', activeWorkspace?.id],
    queryFn: () => projectApi.list(activeWorkspace!.id).then((r) => r.data),
    enabled: Boolean(activeWorkspace?.id),
  });

  const allProjects = projects.data ?? [];

  const capabilities = useQuery({
    queryKey: ['capabilities', 'all', allProjects.map((p) => p.id)],
    queryFn: async () => {
      const responses = await Promise.all(allProjects.map((p) => capabilityApi.list(p.id)));
      const out: Array<Capability & { projectName: string }> = [];
      responses.forEach((response, index) => {
        const project = allProjects[index];
        if (!project) return;
        out.push(...response.data.map((capability) => ({ ...capability, projectName: project.name })));
      });
      return out;
    },
    enabled: allProjects.length > 0,
  });

  const rows = useMemo(() => {
    const arr = Array.isArray(capabilities.data) ? capabilities.data : [];
    return arr;
  }, [capabilities.data]);

  const latestVersions = useQuery({
    queryKey: ['capability-latest-versions', rows.map((capability) => capability.id)],
    queryFn: async () => {
      const entries = await Promise.all(rows.map(async (capability) => {
        const response = await versionApi.list(capability.id);
        const latest = response.data.reduce<typeof response.data[number] | null>(
          (current, version) => (!current || version.version > current.version ? version : current),
          null,
        );
        return [capability.id, latest] as const;
      }));
      return new Map(entries);
    },
    enabled: rows.length > 0,
  });

  if (!session) return null;

  const failedQuery = [workspaces, projects, capabilities].find((query) => query.isError);
  if (failedQuery) return <QueryError message={failedQuery.error} onRetry={() => void failedQuery.refetch()} />;
  // A query waiting on data that does not exist (no workspace, no project)
  // stays pending without fetching; only a query in flight is loading.
  if (workspaces.isPending || projects.isLoading || capabilities.isLoading) {
    return <div className="space-y-6" aria-busy="true"><PageHeader eyebrow="Capabilities" title="Registry" /><Surface className="h-72 animate-pulse bg-surface-2/40"><span className="sr-only">Loading capabilities</span></Surface></div>;
  }

  const empty = rows.length === 0 && !capabilities.isLoading;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Capabilities"
        title="Registry"
        subtitle="Every capability is a multi-agent DAG. Versions are content-addressed. Releases are governed."
        actions={
          <Link href="/app/editor">
            <Button><Plus className="mr-1.5 h-3.5 w-3.5" />Author capability</Button>
          </Link>
        }
      />

      {empty ? (
        <EmptyState
          icon={Boxes}
          title="No capabilities yet"
          description="Author a capability by composing prompts, policies, tools, memory, and guardrails into a DAG."
          action={
            <Link href="/app/editor">
              <Button><Plus className="mr-1.5 h-3.5 w-3.5" />Author first capability</Button>
            </Link>
          }
        />
      ) : (
        <Surface padded={false}>
          <SurfaceHeader
            className="px-5 pt-5"
            title={`${rows.length} capabilities`}
            description="Browse, compare, and inspect versions of every capability in this organisation."
          />
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => { router.push(`/app/capabilities/${r.id}`); }}
            columns={[
              {
                key: 'name',
                header: 'Capability',
                render: (r) => (
                  <Link href={`/app/capabilities/${r.id}`} className="text-text-strong font-medium hover:underline">
                    {r.name}
                  </Link>
                ),
              },
              { key: 'project', header: 'Project', render: (r) => <span className="text-text-muted">{r.projectName}</span> },
              {
                key: 'shape',
                header: 'Shape',
                render: () => (
                  <span className="inline-flex items-center gap-1.5 text-xs text-text-muted">
                    <Workflow className="h-3 w-3" /> multi-agent DAG
                  </span>
                ),
              },
              {
                key: 'latest',
                header: 'Latest',
                render: (r) => {
                  const latest = latestVersions.data?.get(r.id);
                  return latest ? <HashChip hash={latest.manifestHash} /> : <span className="font-mono text-xs text-text-muted">—</span>;
                },
              },
              {
                key: 'hash',
                header: 'Identifier',
                render: (r) => <HashChip hash={r.id} />,
              },
            ]}
          />
        </Surface>
      )}
    </div>
  );
}
