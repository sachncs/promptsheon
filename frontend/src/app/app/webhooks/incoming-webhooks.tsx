'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Inbox, KeyRound, Plus, Trash2 } from 'lucide-react';
import {
  agentSpecificationApi,
  incomingWebhookApi,
  workspaceApi,
  type IncomingWebhook,
} from '@/lib/api';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { useToast } from '@/components/brand/toast';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { getErrorMessage } from '@/lib/errors';

const QUERY_KEY = ['incoming-webhooks'];
const SELECT_CLASS = 'mt-2 h-9 w-full rounded-lg border border-border-subtle bg-surface-1 px-2 text-sm text-text-default';

/** Parses `name=path` lines into an input mapping; blank lines are ignored. */
function parseMapping(text: string): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [name, path] = trimmed.split('=').map((part) => part.trim());
    if (!name || !path) throw new Error(`"${trimmed}" is not name=path`);
    mapping[name] = path;
  }
  return mapping;
}

/** A secret shown once, after create or rotate, until the admin dismisses it. */
function OneTimeSecret({ label, secret, onDismiss }: { label: string; secret: string; onDismiss: () => void }) {
  return (
    <div role="status" className="mt-4 rounded-lg border border-brand/40 bg-surface-2 p-4">
      <p className="text-sm font-medium">Signing secret for {label}</p>
      <p className="mt-1 text-xs text-text-muted">Copy it now: it is not shown again. Senders sign each delivery with it.</p>
      <code className="mt-3 block break-all rounded bg-surface-1 p-2 font-mono text-xs" data-testid="incoming-webhook-secret">{secret}</code>
      <div className="mt-3 flex gap-2">
        <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(secret)}>Copy</Button>
        <Button size="sm" variant="outline" onClick={onDismiss}>Done</Button>
      </div>
    </div>
  );
}

function Deliveries({ webhook }: { webhook: IncomingWebhook }) {
  const deliveries = useQuery({
    queryKey: [...QUERY_KEY, webhook.id, 'deliveries'],
    queryFn: () => incomingWebhookApi.deliveries(webhook.id),
  });
  if (deliveries.isError) return <QueryError message={deliveries.error} onRetry={() => void deliveries.refetch()} />;
  const rows = deliveries.data ?? [];
  if (rows.length === 0) return <p className="px-5 py-3 text-xs text-text-subtle">No deliveries to {webhook.label} yet.</p>;
  return (
    <ul className="divide-y divide-border-subtle px-5 py-2 text-xs">
      {rows.map((delivery) => (
        <li key={delivery.id} className="flex flex-wrap gap-3 py-1.5">
          <span className="text-text-subtle">{new Date(delivery.receivedAt).toLocaleString()}</span>
          <Badge>{delivery.eventType}</Badge>
          {delivery.eventId && <code className="font-mono">{delivery.eventId}</code>}
          <span className="text-text-muted">job {delivery.executionJobId ?? '—'}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Incoming webhooks: signed endpoints that start a durable execution of one of
 * the organization's agents for each verified delivery.
 */
export function IncomingWebhooksSection() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const webhooks = useQuery({ queryKey: QUERY_KEY, queryFn: () => incomingWebhookApi.list() });
  const workspaces = useQuery({ queryKey: ['workspaces', 'all'], queryFn: () => workspaceApi.list().then((r) => r.data) });

  const [label, setLabel] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [agentHash, setAgentHash] = useState('');
  const [events, setEvents] = useState('push');
  const [mapping, setMapping] = useState('');
  const [shownSecret, setShownSecret] = useState<{ label: string; secret: string } | null>(null);
  const [openDeliveries, setOpenDeliveries] = useState<string | null>(null);

  const agents = useQuery({
    queryKey: ['agent-specifications', workspaceId],
    queryFn: () => agentSpecificationApi.list(workspaceId, { pageSize: 100 }).then((r) => r.data.items),
    enabled: workspaceId !== '',
  });

  const create = useMutation({
    mutationFn: () => incomingWebhookApi.create({
      workspaceId,
      label: label.trim(),
      agentHash,
      events: events.split(',').map((event) => event.trim()).filter(Boolean),
      inputMapping: parseMapping(mapping),
    }),
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
      setShownSecret({ label: created.webhook.label, secret: created.secret });
      setLabel('');
      setMapping('');
      toast({ title: 'Incoming webhook added', variant: 'success' });
    },
    onError: (error) => toast({ title: 'Could not add incoming webhook', description: getErrorMessage(error), variant: 'destructive' }),
  });

  const toggle = useMutation({
    mutationFn: (webhook: IncomingWebhook) => incomingWebhookApi.update(webhook.id, { active: !webhook.active }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: QUERY_KEY }),
    onError: (error) => toast({ title: 'Could not update incoming webhook', description: getErrorMessage(error), variant: 'destructive' }),
  });

  const rotate = useMutation({
    mutationFn: async (webhook: IncomingWebhook) => ({ label: webhook.label, secret: await incomingWebhookApi.rotateSecret(webhook.id) }),
    onSuccess: (rotated) => {
      setShownSecret(rotated);
      toast({ title: 'Signing secret rotated', description: 'Deliveries signed with the old secret are now refused.', variant: 'success' });
    },
    onError: (error) => toast({ title: 'Could not rotate the secret', description: getErrorMessage(error), variant: 'destructive' }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => incomingWebhookApi.delete(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
      toast({ title: 'Incoming webhook deleted', variant: 'success' });
    },
    onError: (error) => toast({ title: 'Could not delete incoming webhook', description: getErrorMessage(error), variant: 'destructive' }),
  });

  if (webhooks.isError) return <QueryError message={webhooks.error} onRetry={() => void webhooks.refetch()} />;
  const rows = webhooks.data ?? [];
  const deliveriesFor = rows.find((r) => r.id === openDeliveries);
  const canCreate = label.trim() !== '' && workspaceId !== '' && agentHash !== '' && events.trim() !== '' && !create.isPending;

  return (
    <>
      <Surface>
        <SurfaceHeader
          title="Add an incoming webhook"
          description="Each delivery signed with the webhook's secret starts a run of the agent you choose."
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="incoming-label" className="text-xs uppercase tracking-wider text-text-subtle">Label</label>
            <Input id="incoming-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Deploy notifications" className="mt-2" />
          </div>
          <div>
            <label htmlFor="incoming-events" className="text-xs uppercase tracking-wider text-text-subtle">Event types (comma-separated)</label>
            <Input id="incoming-events" value={events} onChange={(e) => setEvents(e.target.value)} placeholder="push, release" className="mt-2" />
          </div>
          <div>
            <label htmlFor="incoming-workspace" className="text-xs uppercase tracking-wider text-text-subtle">Workspace</label>
            <select
              id="incoming-workspace"
              value={workspaceId}
              onChange={(e) => { setWorkspaceId(e.target.value); setAgentHash(''); }}
              className={SELECT_CLASS}
            >
              <option value="">Choose a workspace</option>
              {(workspaces.data ?? []).map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="incoming-agent" className="text-xs uppercase tracking-wider text-text-subtle">Agent</label>
            <select
              id="incoming-agent"
              value={agentHash}
              onChange={(e) => setAgentHash(e.target.value)}
              disabled={workspaceId === ''}
              className={SELECT_CLASS}
            >
              <option value="">{workspaceId === '' ? 'Choose a workspace first' : 'Choose an agent'}</option>
              {(agents.data ?? []).map((agent) => (
                <option key={agent.hash} value={agent.hash}>{agent.hash.slice(0, 12)} · {agent.status} · {agent.changeReason}</option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="incoming-mapping" className="text-xs uppercase tracking-wider text-text-subtle">
              Input mapping (one name=payload.path per line; empty passes the whole payload)
            </label>
            <textarea
              id="incoming-mapping"
              value={mapping}
              onChange={(e) => setMapping(e.target.value)}
              rows={3}
              placeholder={'ref=ref\nauthor=pusher.name'}
              className="mt-2 w-full rounded-lg border border-border-subtle bg-surface-1 p-2 font-mono text-xs"
            />
          </div>
        </div>
        <div className="mt-4 flex items-center justify-end">
          <Button onClick={() => create.mutate()} disabled={!canCreate}>
            <Plus className="mr-1.5 size-3.5" />
            {create.isPending ? 'Adding…' : 'Add incoming webhook'}
          </Button>
        </div>
        {shownSecret && <OneTimeSecret label={shownSecret.label} secret={shownSecret.secret} onDismiss={() => setShownSecret(null)} />}
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Incoming webhooks"
          description="Senders POST JSON with X-Webhook-Event and X-Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of '<t>.<body>'>."
        />
        {rows.length === 0 ? (
          <EmptyState
            icon={Inbox}
            title="No incoming webhooks"
            description="Add one to start an agent from another system's events."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <>
            <DataTable
              className="rounded-none border-0 border-t border-border-subtle"
              rows={rows}
              rowKey={(r) => r.id}
              columns={[
                { key: 'label', header: 'Label', render: (r) => <span className="text-sm">{r.label}</span> },
                { key: 'url', header: 'Endpoint', render: (r) => <code className="font-mono text-xs">/api/webhooks/incoming/{r.id}</code> },
                {
                  key: 'events',
                  header: 'Events',
                  render: (r) => <div className="flex flex-wrap gap-1">{r.events.map((ev) => <Badge key={ev}>{ev}</Badge>)}</div>,
                },
                { key: 'agent', header: 'Agent', render: (r) => <code className="font-mono text-xs">{r.agentHash.slice(0, 12)}</code> },
                {
                  key: 'active',
                  header: 'Active',
                  render: (r) => <Switch aria-label={`${r.active ? 'Pause' : 'Resume'} ${r.label}`} checked={r.active} onCheckedChange={() => toggle.mutate(r)} />,
                },
                {
                  key: 'actions',
                  header: '',
                  render: (r) => (
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="outline" aria-expanded={openDeliveries === r.id} onClick={() => setOpenDeliveries(openDeliveries === r.id ? null : r.id)}>
                        Deliveries
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => rotate.mutate(r)} disabled={rotate.isPending}>
                        <KeyRound className="mr-1 size-3" />
                        Rotate secret
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => remove.mutate(r.id)}>
                        <Trash2 className="mr-1 size-3" />
                        Delete
                      </Button>
                    </div>
                  ),
                },
              ]}
            />
            {deliveriesFor && (
              <div className="border-t border-border-subtle">
                <Deliveries webhook={deliveriesFor} />
              </div>
            )}
          </>
        )}
      </Surface>
    </>
  );
}
