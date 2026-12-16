'use client';

import Link from 'next/link';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { alertApi, type Alert } from '@/lib/api';
import { alertLinks } from '@/lib/alerts';
import { getErrorMessage } from '@/lib/errors';
import { useRequireSession } from '@/hooks/use-session';
import { useActiveAlerts, useAlertRules } from '@/hooks/use-active-alerts';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { useToast } from '@/components/brand/toast';
import { Button } from '@/components/ui/button';

export default function AlertsActivePage() {
  const session = useRequireSession();
  const qc = useQueryClient();
  const { toast } = useToast();
  const alerts = useActiveAlerts();
  // A rule's type says where its alert leads; an alert whose rule was deleted still shows.
  const rules = useAlertRules();
  const ruleTypes = new Map((rules.data ?? []).map((rule) => [rule.id, rule.type]));

  const acknowledge = useMutation({
    mutationFn: (id: string) => alertApi.acknowledge(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['alerts'] });
      toast({ title: 'Alert acknowledged', variant: 'success', description: 'It no longer counts in the navigation; it resolves when the rule stops breaching.' });
    },
    onError: (err) => toast({ title: 'Could not acknowledge the alert', variant: 'destructive', description: getErrorMessage(err) }),
  });

  if (!session) return null;
  if (alerts.isError) return <QueryError message={alerts.error} onRetry={() => void alerts.refetch()} />;
  const rows: Alert[] = alerts.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Observability"
        title="Active alerts"
        subtitle="Firing now. Follow an alert's links to what fired it; acknowledge it once someone is on it."
        actions={<Button asChild variant="outline" size="sm"><Link href="/app/alerts/rules">Alert rules</Link></Button>}
      />
      {rules.isError ? <QueryError message={rules.error} onRetry={() => void rules.refetch()} /> : null}
      {alerts.isPending ? (
        <Surface><div aria-busy="true" className="text-sm text-text-muted">Loading alerts…</div></Surface>
      ) : rows.length === 0 ? (
        <EmptyState icon={Bell} title="All clear" description="No active alerts. New alerts from eval regressions, spend, latency spikes, or approval windows appear here." />
      ) : (
        <Surface padded={false}>
          <SurfaceHeader className="px-5 pt-5" title={`${rows.length} active`} />
          <ul className="divide-y divide-border-subtle">
            {rows.map((a) => (
              <li key={a.id} className="flex flex-wrap items-start gap-3 px-5 py-4">
                <StatusPill kind={statusKindOf(a.severity, 'warning')} label={a.severity} />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm text-text-strong">{a.ruleName}</div>
                  <div className="text-xs text-text-muted">{a.message}</div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-xs">
                    {alertLinks(a, a.ruleId ? ruleTypes.get(a.ruleId) : undefined).map((link) => (
                      <Link key={link.href} href={link.href} className="font-medium text-brand-highlight hover:underline">
                        {link.label}
                      </Link>
                    ))}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-2">
                  <time className="text-xs text-text-subtle" dateTime={a.triggeredAt}>{new Date(a.triggeredAt).toLocaleString()}</time>
                  {a.acknowledgedAt ? (
                    <span className="text-xs text-text-muted">Acknowledged {new Date(a.acknowledgedAt).toLocaleString()}</span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={acknowledge.isPending && acknowledge.variables === a.id}
                      onClick={() => acknowledge.mutate(a.id)}
                    >
                      Acknowledge
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Surface>
      )}
    </div>
  );
}
