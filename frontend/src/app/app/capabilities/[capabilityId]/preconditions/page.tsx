'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, ShieldAlert } from 'lucide-react';
import { preconditionApi, type Precondition } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { useToast } from '@/components/brand/toast';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { StatusPill } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { QueryError } from '@/components/brand/query-error';
import { getErrorMessage } from '@/lib/errors';

export default function PreconditionsPage() {
  const params = useParams<{ capabilityId: string }>();
  const capabilityId = params.capabilityId;
  const session = useRequireSession();
  const qc = useQueryClient();
  const { toast } = useToast();

  const data = useQuery({
    queryKey: ['preconditions', capabilityId],
    queryFn: () => preconditionApi.list(capabilityId!).then((r) => r.data),
    enabled: Boolean(capabilityId) && Boolean(session),
  });

  const rows: Precondition[] = data.data ?? [];

  const [name, setName] = useState('');
  const [command, setCommand] = useState('');

  const create = useMutation({
    mutationFn: () => preconditionApi.create({ capabilityId, name: name.trim(), command: command.trim() }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['preconditions', capabilityId] });
      setName('');
      setCommand('');
      toast({ title: 'Precondition created', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Create failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const toggle = useMutation({
    mutationFn: (row: Precondition) =>
      preconditionApi.update(row.id, { enabled: !row.enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['preconditions', capabilityId] });
      toast({ title: 'Precondition updated', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Update failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  if (!session) return null;
  if (data.isError) return <QueryError message={data.error} onRetry={() => void data.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Capability"
        title="Preconditions"
        subtitle="Shell checks recorded for this capability. They are not yet run before an invocation, so a failing one does not block a call."
      />

      <Surface>
        <SurfaceHeader
          title="New precondition"
          description="Recorded with the capability; not yet enforced at invocation."
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="precondition-name" className="text-xs uppercase tracking-wider text-text-subtle">Name</label>
            <Input id="precondition-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="PG reachable"
              className="mt-2"
            />
          </div>
          <div>
            <label htmlFor="precondition-command" className="text-xs uppercase tracking-wider text-text-subtle">Command</label>
            <Input id="precondition-command"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="pg_isready -h $DB_HOST"
              mono
              className="mt-2"
            />
          </div>
        </div>
        <div className="mt-4 flex items-center justify-between">
          <div className="text-xs text-text-subtle">Preconditions apply to every version of this capability.</div>
          <Button
            onClick={() => create.mutate()}
            disabled={!name.trim() || !command.trim() || create.isPending}
          >
            <Plus className="mr-1.5 size-3.5" />
            {create.isPending ? 'Creating…' : 'Create precondition'}
          </Button>
        </div>
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Configured" description={`${rows.length} precondition(s)`} />
        {rows.length === 0 ? (
          <EmptyState
            icon={ShieldAlert}
            title="No preconditions yet"
            description="Create one above to gate invocations on a shell check."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            columns={[
              {
                key: 'name',
                header: 'Name',
                render: (r) => <span className="font-medium text-text-strong">{r.name}</span>,
              },
              {
                key: 'command',
                header: 'Command',
                render: (r) => <code className="font-mono text-xs text-text-muted">{r.command}</code>,
              },
              {
                key: 'enabled',
                header: 'Enabled',
                render: (r) => (
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={r.enabled}
                      aria-label={`Enable ${r.name}`}
                      onCheckedChange={() => toggle.mutate(r)}
                    />
                    <StatusPill
                      kind={r.enabled ? 'approved' : 'neutral'}
                      label={r.enabled ? 'On' : 'Off'}
                    />
                  </div>
                ),
              },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
