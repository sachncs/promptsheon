'use client';

import Link from 'next/link';
import { BellRing } from 'lucide-react';
import { useActiveAlerts, useAlertRules } from '@/hooks/use-active-alerts';
import { ACTIVE_ALERTS_HREF, alertLinks, unacknowledgedAlerts } from '@/lib/alerts';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';

/** Most alerts the notice lists; the alerts page has them all. */
const MAX_LISTED = 3;

/**
 * The control plane's notice of alerts firing that nobody has acknowledged, each with links to
 * what fired it. Renders nothing while all is clear, so it only takes space when it matters.
 */
export function FiringAlertsNotice() {
  const alerts = useActiveAlerts();
  const firing = unacknowledgedAlerts(alerts.data ?? []);
  const rules = useAlertRules(firing.length > 0);
  const ruleTypes = new Map((rules.data ?? []).map((rule) => [rule.id, rule.type]));

  if (alerts.isError) return <QueryError message={alerts.error} onRetry={() => void alerts.refetch()} />;
  if (firing.length === 0) return null;

  return (
    <section aria-labelledby="firing-alerts-title" className="rounded-xl border border-destructive/40 bg-destructive/5 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <BellRing className="size-4 text-destructive" aria-hidden="true" />
          <h2 id="firing-alerts-title" className="text-sm font-semibold text-text-strong">
            {firing.length === 1 ? '1 alert firing' : `${firing.length} alerts firing`}
          </h2>
        </div>
        <Button asChild variant="outline" size="sm"><Link href={ACTIVE_ALERTS_HREF}>View alerts</Link></Button>
      </div>
      <ul className="mt-3 space-y-3">
        {firing.slice(0, MAX_LISTED).map((alert) => (
          <li key={alert.id} className="flex flex-wrap items-start gap-3 text-sm">
            <StatusPill kind={statusKindOf(alert.severity, 'warning')} label={alert.severity} />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-text-strong">{alert.ruleName}</div>
              <div className="text-xs text-text-muted">{alert.message}</div>
              <div className="mt-1 flex flex-wrap gap-x-4 text-xs">
                {alertLinks(alert, alert.ruleId ? ruleTypes.get(alert.ruleId) : undefined).map((link) => (
                  <Link key={link.href} href={link.href} className="font-medium text-brand-highlight hover:underline">{link.label}</Link>
                ))}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
