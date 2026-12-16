'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, ScrollText, ShieldCheck } from 'lucide-react';
import { auditApi, type AuditEntry } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { HashChip } from '@/components/brand/hash-chip';
import { EmptyState } from '@/components/brand/empty-state';
import { ThemedTooltip } from '@/components/brand/themed-tooltip';
import { Tabs, TabsList, TabsTrigger } from '@/components/brand/tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Drawer, DrawerContent } from '@/components/brand/drawer';
import { ThemedSelect } from '@/components/brand/themed-select';
import { QueryError } from '@/components/brand/query-error';
import { auditActionLabel, auditActorLabel, auditCapabilityHref, auditResourceHref, auditResourceLabel } from '@/lib/audit-entry';

const DATE_RANGES = ['24h', '7d', '30d', 'all'] as const;
type DateRange = (typeof DATE_RANGES)[number];

function withinRange(ts: string | undefined, range: DateRange): boolean {
  if (!ts) return true;
  if (range === 'all') return true;
  const t = new Date(ts).getTime();
  const day = 24 * 60 * 60 * 1000;
  const window = range === '24h' ? day : range === '7d' ? 7 * day : 30 * day;
  return Date.now() - t <= window;
}

export default function AuditPage() {
  const session = useRequireSession();
  const [range, setRange] = useState<DateRange>('7d');
  const [resource, setResource] = useState<string>('');
  const [action, setAction] = useState<string>('');
  const [actorFilter, setActorFilter] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  const audit = useQuery({
    queryKey: ['audit', 'all'],
    queryFn: () => auditApi.list().then((r) => r.data),
    enabled: Boolean(session),
  });
  const allRows = useMemo(() => audit.data ?? [], [audit.data]);

  const resourceOptions = useMemo(() => {
    const set = new Set<string>();
    for (const r of allRows) if (r.resource) set.add(r.resource);
    return [
      { value: '', label: 'All resources' },
      ...[...set].sort().map((v) => ({ value: v, label: v })),
    ];
  }, [allRows]);

  const actionOptions = useMemo(() => {
    const set = new Set<string>();
    for (const r of allRows) if (r.action) set.add(r.action);
    return [
      { value: '', label: 'All actions' },
      ...[...set].sort().map((v) => ({ value: v, label: v })),
    ];
  }, [allRows]);

  const filtered = useMemo(() => {
    return allRows.filter((r) => {
      if (!withinRange(r.timestamp, range)) return false;
      if (resource && r.resource !== resource) return false;
      if (action && r.action !== action) return false;
      if (actorFilter) {
        const needle = actorFilter.toLowerCase();
        if (!r.userId.toLowerCase().includes(needle) && !(r.actorName ?? '').toLowerCase().includes(needle)) return false;
      }
      return true;
    });
  }, [allRows, range, resource, action, actorFilter]);

  const open = openId ? filtered.find((r) => r.id === openId) : null;

  if (!session) return null;
  if (audit.isError) return <QueryError message={audit.error} onRetry={() => void audit.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Release"
        title="Audit log"
        subtitle="Hash-linked, append-only record of every change: who did what, to which resource. Open an entry for its details and a link to what it records."
      />

      <Surface>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm text-text-muted">
            <ShieldCheck className="size-4 text-success" />
            <span>
              Chain integrity: <span className="font-medium text-text-default">unverified on first load</span>.
              Verify any row via the chain link in the drawer.
            </span>
          </div>
          <span className="text-xs text-text-subtle">{filtered.length.toLocaleString()} of {allRows.length.toLocaleString()} entries</span>
        </div>
      </Surface>

      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={range} onValueChange={(v) => setRange(v as DateRange)}>
          <TabsList>
            {DATE_RANGES.map((r) => (
              <TabsTrigger key={r} value={r}>{r === 'all' ? 'All' : r}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <ThemedSelect
          value={resource}
          onValueChange={setResource}
          options={resourceOptions}
          ariaLabel="Resource filter"
          triggerClassName="w-48"
        />
        <ThemedSelect
          value={action}
          onValueChange={setAction}
          options={actionOptions}
          ariaLabel="Action filter"
          triggerClassName="w-56"
        />
        <Input
          value={actorFilter}
          onChange={(e) => setActorFilter(e.target.value)}
          placeholder="Actor contains…"
          className="max-w-48"
        />
      </div>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Entries" />
        {filtered.length === 0 ? (
          <EmptyState
            icon={ScrollText}
            title={allRows.length === 0 ? 'No audit entries yet' : 'No entries match the filter'}
            description="Audit rows are appended on every mutation across capabilities, releases, approvals, eval, audit, and admin actions."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={filtered}
            rowKey={(r) => r.id}
            onRowClick={(r) => setOpenId(r.id)}
            columns={[
              {
                key: 'when',
                header: 'When',
                render: (r) => (
                  <span className="font-mono text-xs text-text-muted">
                    {new Date(r.timestamp).toLocaleString()}
                  </span>
                ),
              },
              {
                key: 'action',
                header: 'Action',
                // A button, so an entry opens from the keyboard too; the row click is a mouse shortcut.
                render: (r) => (
                  <button
                    type="button"
                    onClick={() => setOpenId(r.id)}
                    className="rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    <span className="block text-sm font-medium text-text-strong hover:underline">{auditActionLabel(r.action)}</span>
                    <code className="block font-mono text-[11px] text-text-muted">{r.action}</code>
                  </button>
                ),
              },
              {
                key: 'resource',
                header: 'Resource',
                render: (r) => <span className="text-sm">{auditResourceLabel(r)}</span>,
              },
              {
                key: 'actor',
                header: 'Actor',
                render: (r) => <span className="text-sm">{auditActorLabel(r)}</span>,
              },
              {
                key: 'hash',
                header: 'Hash',
                render: (r) => <HashChip hash={r.entryHash} />,
              },
              {
                key: 'verify',
                header: '',
                render: () => (
                  <ThemedTooltip content="Open row to verify chain link">
                    <CheckCircle2 className="size-4 text-text-subtle" />
                  </ThemedTooltip>
                ),
              },
            ]}
          />
        )}
      </Surface>

      <Drawer open={Boolean(open)} onOpenChange={(o) => !o && setOpenId(null)}>
        {open && (
          <DrawerContent
            title={auditActionLabel(open.action)}
            description={`${open.action} · ${new Date(open.timestamp).toLocaleString()}`}
          >
            <div className="space-y-5">
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">What</div>
                  <div className="mt-1 text-sm text-text-default">{auditResourceLabel(open)}</div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">Who</div>
                  <div className="mt-1 text-sm text-text-default">{auditActorLabel(open)}</div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">Resource</div>
                  <div className="mt-1 font-mono text-xs text-text-default">{open.resourceKind}</div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">Resource id</div>
                  <div className="mt-1 font-mono text-xs text-text-default">{open.resourceId}</div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">Actor</div>
                  <div className="mt-1 font-mono text-xs text-text-default">{open.userId}</div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">Action</div>
                  <div className="mt-1 font-mono text-xs text-text-default">{open.action}</div>
                </div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-wider text-text-subtle">Hash</div>
                <div className="mt-1"><HashChip hash={open.entryHash} /></div>
              </div>
              {open.details && (
                <div>
                  <div className="text-xs uppercase tracking-wider text-text-subtle">Details</div>
                  <pre tabIndex={0} className="mt-2 max-h-72 overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
                    {open.details}
                  </pre>
                </div>
              )}
              <AuditEntryLinks entry={open} />
              {/* The button renders as the link itself: a link inside a button is two nested controls. */}
              <Button variant="outline" className="w-full" asChild>
                <a href="/api/audit/verify" target="_blank" rel="noreferrer">Run chain verification</a>
              </Button>
            </div>
          </DrawerContent>
        )}
      </Drawer>
    </div>
  );
}

/** Links from an audit entry to the page of what it records and, for a release, its capability. */
function AuditEntryLinks({ entry }: { entry: AuditEntry }) {
  const resourceHref = auditResourceHref(entry);
  const capabilityHref = auditCapabilityHref(entry);
  if (!resourceHref && !capabilityHref) return null;
  return (
    <nav aria-label="Open what this entry records" className="flex flex-wrap gap-2">
      {resourceHref ? (
        <Button asChild size="sm" variant="secondary">
          <Link href={resourceHref}>Open {entry.resourceKind.replace(/[_-]+/g, ' ')}</Link>
        </Button>
      ) : null}
      {capabilityHref ? (
        <Button asChild size="sm" variant="secondary">
          <Link href={capabilityHref}>Open capability</Link>
        </Button>
      ) : null}
    </nav>
  );
}
