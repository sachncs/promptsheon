'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { preconditionApi, userApi, type Precondition } from '@/lib/api';
import { checkSummaryOf, parseTimeoutSec, PRECONDITION_EXECUTABLES_VARIABLE, TIMEOUT_RANGE_SEC } from '@/lib/precondition-check';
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

const DEFAULT_TIMEOUT_SEC = '60';

/** The form shared by creating and editing: what runs and how long it may take. */
interface Draft {
  name: string;
  command: string;
  timeout: string;
}

const EMPTY_DRAFT: Draft = { name: '', command: '', timeout: DEFAULT_TIMEOUT_SEC };

function draftOf(precondition: Precondition): Draft {
  return { name: precondition.name, command: precondition.command, timeout: String(precondition.timeoutSec) };
}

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
  const me = useQuery({ queryKey: ['me'], queryFn: () => userApi.me().then((r) => r.data), enabled: Boolean(session) });
  const isAdmin = me.data?.role === 'admin';

  const rows: Precondition[] = data.data ?? [];

  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<{ id: string; draft: Draft } | null>(null);
  const invalidate = () => qc.invalidateQueries({ queryKey: ['preconditions', capabilityId] });

  const create = useMutation({
    mutationFn: (timeoutSec: number) =>
      preconditionApi.create({ capabilityId, name: draft.name.trim(), command: draft.command.trim(), timeoutSec }),
    onSuccess: () => {
      void invalidate();
      setDraft(EMPTY_DRAFT);
      toast({ title: 'Precondition created', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Create failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const save = useMutation({
    mutationFn: (change: { id: string; name: string; command: string; timeoutSec: number }) =>
      preconditionApi.update(change.id, { name: change.name, command: change.command, timeoutSec: change.timeoutSec }),
    onSuccess: () => {
      void invalidate();
      setEditing(null);
      toast({ title: 'Precondition saved', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Save failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const toggle = useMutation({
    mutationFn: (row: Precondition) => preconditionApi.update(row.id, { enabled: !row.enabled }),
    onSuccess: () => {
      void invalidate();
      toast({ title: 'Precondition updated', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Update failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const remove = useMutation({
    mutationFn: (row: Precondition) => preconditionApi.delete(row.id),
    onSuccess: () => {
      void invalidate();
      toast({ title: 'Precondition deleted', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Delete failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  if (!session) return null;
  if (data.isError) return <QueryError message={data.error} onRetry={() => void data.refetch()} />;

  const createTimeout = parseTimeoutSec(draft.timeout);
  const editTimeout = editing ? parseTimeoutSec(editing.draft.timeout) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Capability"
        title="Preconditions"
        subtitle="Programs that must exit 0 before any version of this capability runs. Each enabled one runs on the server before every run, replay, evaluation, red-team campaign and self-evolve cycle; one that fails, times out or is refused stops the invocation with PRECONDITION_FAILED before any model is called."
      />

      <Surface>
        <SurfaceHeader
          title="How they run"
          description="Without a shell: the command is split into a program and its arguments once, when saved, and nothing in it is expanded. The program gets no environment but a fixed PATH, an empty working directory, no input, its timeout and a 64 KiB output cap."
        />
        <p className="text-sm text-text-muted">
          The program must be an absolute path the operator listed in <code className="font-mono text-xs">{PRECONDITION_EXECUTABLES_VARIABLE}</code>.
          Until the operator lists one, this server runs no precondition, and every invocation of a capability with an enabled precondition is refused.
          A check&apos;s result is reused for 15 seconds.
        </p>
      </Surface>

      {isAdmin ? (
        <Surface>
          <SurfaceHeader title="New precondition" description="Only admins can add, change, switch or delete preconditions; every change is audited." />
          <div className="grid gap-3 sm:grid-cols-[1fr_2fr_8rem]">
            <div>
              <label htmlFor="precondition-name" className="text-xs uppercase tracking-wider text-text-subtle">Name</label>
              <Input id="precondition-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="PG reachable" className="mt-2" />
            </div>
            <div>
              <label htmlFor="precondition-command" className="text-xs uppercase tracking-wider text-text-subtle">Command</label>
              <Input
                id="precondition-command"
                value={draft.command}
                onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                placeholder="/usr/bin/pg_isready -h db.internal -p 5432"
                mono
                className="mt-2"
              />
            </div>
            <div>
              <label htmlFor="precondition-timeout" className="text-xs uppercase tracking-wider text-text-subtle">Timeout (s)</label>
              <Input
                id="precondition-timeout"
                inputMode="numeric"
                value={draft.timeout}
                onChange={(e) => setDraft({ ...draft, timeout: e.target.value })}
                aria-invalid={createTimeout === null}
                className="mt-2"
              />
            </div>
          </div>
          <div className="mt-4 flex items-center justify-between gap-4">
            <div className="text-xs text-text-subtle">
              Quote an argument with spaces or shell characters in single quotes. Timeout: {TIMEOUT_RANGE_SEC.min}–{TIMEOUT_RANGE_SEC.max} seconds.
            </div>
            <Button
              onClick={() => createTimeout !== null && create.mutate(createTimeout)}
              disabled={!draft.name.trim() || !draft.command.trim() || createTimeout === null || create.isPending}
            >
              <Plus className="mr-1.5 size-3.5" />
              {create.isPending ? 'Creating…' : 'Create precondition'}
            </Button>
          </div>
        </Surface>
      ) : (
        <p className="text-sm text-text-muted">Only an admin can add, change, switch or delete preconditions.</p>
      )}

      {isAdmin && editing ? (
        <Surface>
          <SurfaceHeader title={`Edit ${rows.find((row) => row.id === editing.id)?.name ?? 'precondition'}`} description="Saving splits the command again; an enabled precondition must name an allowed program." />
          <div className="grid gap-3 sm:grid-cols-[1fr_2fr_8rem]">
            <div>
              <label htmlFor="precondition-edit-name" className="text-xs uppercase tracking-wider text-text-subtle">Name</label>
              <Input id="precondition-edit-name" value={editing.draft.name} onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, name: e.target.value } })} className="mt-2" />
            </div>
            <div>
              <label htmlFor="precondition-edit-command" className="text-xs uppercase tracking-wider text-text-subtle">Command</label>
              <Input id="precondition-edit-command" value={editing.draft.command} onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, command: e.target.value } })} mono className="mt-2" />
            </div>
            <div>
              <label htmlFor="precondition-edit-timeout" className="text-xs uppercase tracking-wider text-text-subtle">Timeout (s)</label>
              <Input
                id="precondition-edit-timeout"
                inputMode="numeric"
                value={editing.draft.timeout}
                onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, timeout: e.target.value } })}
                aria-invalid={editTimeout === null}
                className="mt-2"
              />
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button
              onClick={() => editTimeout !== null && save.mutate({ id: editing.id, name: editing.draft.name.trim(), command: editing.draft.command.trim(), timeoutSec: editTimeout })}
              disabled={!editing.draft.name.trim() || !editing.draft.command.trim() || editTimeout === null || save.isPending}
            >
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </Surface>
      ) : null}

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Configured" description={`${rows.length} precondition(s), run in this order`} />
        {rows.length === 0 ? (
          <EmptyState
            icon={ShieldAlert}
            title="No preconditions yet"
            description={isAdmin ? 'Create one above to gate invocations on a program that must exit 0.' : 'An admin can add one to gate invocations on a program that must exit 0.'}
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
                render: (r) => (
                  <div className="space-y-1">
                    <code className="font-mono text-xs text-text-muted">{r.command}</code>
                    {r.argv.length === 0 ? <div className="text-xs text-warning">Needs a shell; an admin must rewrite it before it can be enabled.</div> : null}
                  </div>
                ),
              },
              {
                key: 'timeout',
                header: 'Timeout',
                render: (r) => <span className="text-xs text-text-muted">{r.timeoutSec}s</span>,
              },
              {
                key: 'lastCheck',
                header: 'Last check',
                render: (r) => {
                  const summary = checkSummaryOf(r);
                  return (
                    <div className="max-w-sm space-y-1">
                      <StatusPill kind={summary.kind} label={summary.label} />
                      {r.lastCheck ? <div className="text-xs text-text-subtle">{new Date(r.lastCheck.checkedAt).toLocaleString()}</div> : null}
                      {summary.detail ? <div className="break-words text-xs text-text-muted">{summary.detail}</div> : null}
                    </div>
                  );
                },
              },
              {
                key: 'enabled',
                header: 'Enabled',
                render: (r) => (
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={r.enabled}
                      aria-label={`Enable ${r.name}`}
                      disabled={!isAdmin || toggle.isPending}
                      onCheckedChange={() => toggle.mutate(r)}
                    />
                    <StatusPill kind={r.enabled ? 'approved' : 'neutral'} label={r.enabled ? 'On' : 'Off'} />
                  </div>
                ),
              },
              ...(isAdmin
                ? [{
                    key: 'actions',
                    header: '',
                    render: (r: Precondition) => (
                      <div className="flex justify-end gap-1">
                        <Button variant="ghost" size="sm" aria-label={`Edit ${r.name}`} onClick={() => setEditing({ id: r.id, draft: draftOf(r) })}>
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Delete ${r.name}`}
                          disabled={remove.isPending}
                          onClick={() => {
                            if (window.confirm(`Delete precondition "${r.name}"?`)) remove.mutate(r);
                          }}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ),
                  }]
                : []),
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
