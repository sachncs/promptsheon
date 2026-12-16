'use client';

import { useQuery, useMutation } from '@tanstack/react-query';
import { FlaskConical, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useRequireSession } from '@/hooks/use-session';
import { capabilityApi, evalSuiteApi, projectApi, workspaceApi, type EvalSuite } from '@/lib/api';
import { PageHeader } from '@/components/brand/page-header';
import { Surface } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';
import { useToast } from '@/components/brand/toast';
import { getErrorMessage } from '@/lib/errors';

export default function EvalSuitesPage() {
  const session = useRequireSession();
  const router = useRouter();
  const { toast } = useToast();
  const suites = useQuery({
    queryKey: ['eval-suites'],
    queryFn: () => evalSuiteApi.list(),
    enabled: Boolean(session),
  });
  const workspaces = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => workspaceApi.list(1, 100).then((r) => r.data),
    enabled: Boolean(session),
  });
  const workspaceId = workspaces.data?.[0]?.id;
  const projects = useQuery({
    queryKey: ['projects', workspaceId],
    queryFn: () => projectApi.list(workspaceId!).then((r) => r.data),
    enabled: Boolean(workspaceId),
  });
  const projectIds = (projects.data ?? []).map((project) => project.id);
  const capabilities = useQuery({
    queryKey: ['capabilities', 'eval-suites', projectIds],
    queryFn: async () => {
      const responses = await Promise.all(projectIds.map((projectId) => capabilityApi.list(projectId)));
      return responses.flatMap((response, index) => response.data.map((capability) => ({
        ...capability,
        projectName: projects.data?.[index]?.name ?? 'Project',
      })));
    },
    enabled: projectIds.length > 0,
  });
  const [capabilityId, setCapabilityId] = useState('');
  const [name, setName] = useState('');
  const [passThreshold, setPassThreshold] = useState(0.92);
  const [borderlineBand, setBorderlineBand] = useState(0.05);
  const [graderPattern, setGraderPattern] = useState('hello');
  const [graderField, setGraderField] = useState<'output' | 'transcript' | 'metadata'>('output');

  const createSuite = useMutation({
    mutationFn: () => evalSuiteApi.create({
      capabilityId,
      name,
      passThreshold,
      borderlineBand,
      initialGraders: [
        {
          name: 'match',
          kind: 'regex_match',
          weight: 1,
          config: { pattern: graderPattern, field: graderField, kind: 'regex_match' },
        },
      ],
    }),
    onSuccess: ({ data: suite }) => {
      void suites.refetch();
      setName('');
      toast({ title: `Suite ${suite.name} created`, description: 'It is listed below; open it to run it.', variant: 'success' });
    },
  });

  if (!session) return null;
  const failedQuery = [suites, workspaces, projects, capabilities].find((query) => query.isError);
  if (failedQuery) {
    return <QueryError message={failedQuery.error} onRetry={() => void failedQuery.refetch()} />;
  }
  // Projects and capabilities wait on a workspace and a project; with none
  // they never fetch, so only an in-flight request counts as loading.
  if (suites.isPending || workspaces.isPending || projects.isLoading || capabilities.isLoading) {
    return <div className="space-y-6" aria-busy="true"><PageHeader eyebrow="Quality" title="Eval suites" /><Surface className="h-72 animate-pulse bg-surface-2/40"><span className="sr-only">Loading evaluation suites</span></Surface></div>;
  }
  const rows: EvalSuite[] = suites.data ?? [];
  const capabilityOptions = capabilities.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Quality"
        title="Eval suites"
        subtitle="Versioned, threshold-gated collections of eval cases. Borderline cases auto-route to human review."
      />

      <Surface>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="text-xs uppercase tracking-wider text-text-subtle" htmlFor="eval-capability">Capability</label>
            <ThemedSelect
              id="eval-capability"
              value={capabilityId}
              onValueChange={setCapabilityId}
              options={capabilityOptions.map((capability) => ({ value: capability.id, label: `${capability.name} · ${capability.projectName}` }))}
              ariaLabel="Capability"
              triggerClassName="mt-2 w-full"
              placeholder={capabilities.isLoading ? 'Loading capabilities…' : 'Choose a capability'}
              disabled={capabilities.isLoading || capabilityOptions.length === 0}
            />
            {capabilityOptions.length === 0 && !capabilities.isLoading ? (
              <p className="mt-2 text-xs text-text-muted">Author a capability before creating an evaluation suite.</p>
            ) : null}
          </div>
          <div>
            <label htmlFor="eval-suite-name" className="text-xs uppercase tracking-wider text-text-subtle">Suite name</label>
            <input
              id="eval-suite-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-2 w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-2 text-sm text-text-default focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30"
              placeholder="smoke"
            />
          </div>
          <div>
            <label htmlFor="eval-pass-threshold" className="text-xs uppercase tracking-wider text-text-subtle">Pass threshold</label>
            <input
              type="number"
              step="0.01"
              min={0}
              max={1}
              id="eval-pass-threshold"
              value={passThreshold}
              onChange={(e) => setPassThreshold(Number(e.target.value))}
              className="mt-2 w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-2 text-sm text-text-default"
            />
          </div>
          <div>
            <label htmlFor="eval-borderline-band" className="text-xs uppercase tracking-wider text-text-subtle">Borderline band</label>
            <input
              type="number"
              step="0.01"
              min={0}
              max={1}
              id="eval-borderline-band"
              value={borderlineBand}
              onChange={(e) => setBorderlineBand(Number(e.target.value))}
              className="mt-2 w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-2 text-sm text-text-default"
            />
          </div>
          <div>
            <label htmlFor="eval-grader-pattern" className="text-xs uppercase tracking-wider text-text-subtle">Regex pattern</label>
            <input
              id="eval-grader-pattern"
              value={graderPattern}
              onChange={(e) => setGraderPattern(e.target.value)}
              className="mt-2 w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-2 text-sm font-mono"
            />
          </div>
          <div>
            <label htmlFor="eval-grader-field" className="text-xs uppercase tracking-wider text-text-subtle">Match field</label>
            <div className="mt-2">
              <ThemedSelect
                id="eval-grader-field"
                value={graderField}
                onValueChange={(v) => setGraderField(v as 'output' | 'transcript' | 'metadata')}
                options={[
                  { value: 'output', label: 'output' },
                  { value: 'transcript', label: 'transcript' },
                  { value: 'metadata', label: 'metadata' },
                ]}
                ariaLabel="Grader match field"
                triggerClassName="w-full"
              />
            </div>
          </div>
        </div>
        <div className="mt-4 flex items-center gap-2">
          <Button
            onClick={() => createSuite.mutate()}
            disabled={!capabilityId || !name || createSuite.isPending}
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" />{createSuite.isPending ? 'Creating…' : 'Create suite (v1)'}
          </Button>
        </div>
        {createSuite.isError ? (
          <p role="alert" className="mt-2 text-sm text-destructive">Could not create the suite: {getErrorMessage(createSuite.error)}</p>
        ) : null}
      </Surface>

      <Surface padded={false}>
        {rows.length === 0 ? (
          <EmptyState
            icon={FlaskConical}
            title="No suites yet"
            description="Create a suite with a starter regex grader to land gate decisions on a deterministic test."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => { router.push(`/app/eval/suites/${r.id}`); }}
            columns={[
              {
                key: 'name',
                header: 'Name',
                // A link, so the suite opens from the keyboard too; the row click is a mouse shortcut.
                render: (r) => <Link href={`/app/eval/suites/${r.id}`} onClick={(e) => e.stopPropagation()} className="font-medium text-text-strong hover:underline">{r.name}</Link>,
              },
              { key: 'capability', header: 'Capability', render: (r) => <span className="font-mono text-xs">{r.capabilityId}</span> },
              { key: 'threshold', header: 'Threshold', render: (r) => `${(r.passThreshold * 100).toFixed(0)}%` },
              { key: 'borderline', header: 'Borderline', render: (r) => `±${(r.borderlineBand * 100).toFixed(0)}%` },
              { key: 'version', header: 'Version', render: (r) => `v${r.currentVersion}` },
              {
                key: 'created',
                header: 'Created',
                render: (r) => new Date(r.createdAt).toLocaleDateString(),
              },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
