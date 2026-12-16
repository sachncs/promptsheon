'use client';

import { useQuery } from '@tanstack/react-query';
import { alertApi } from '@/lib/api';
import { ACTIVE_ALERTS_QUERY_KEY, ALERT_POLL_MS } from '@/lib/alerts';
import { useSession } from '@/hooks/use-session';

/**
 * The organization's firing alerts, read again each minute as the server evaluates its rules,
 * so the sidebar count, the control plane notice and the alerts page agree and stay current.
 */
export function useActiveAlerts() {
  const session = useSession();
  return useQuery({
    queryKey: ACTIVE_ALERTS_QUERY_KEY,
    queryFn: () => alertApi.listAlerts('active').then((r) => r.data),
    enabled: Boolean(session),
    refetchInterval: ALERT_POLL_MS,
  });
}

/** The organization's alert rules, which say what type of rule raised each alert. */
export function useAlertRules(enabled = true) {
  const session = useSession();
  return useQuery({
    queryKey: ['alert-rules'],
    queryFn: () => alertApi.listRules().then((r) => r.data),
    enabled: enabled && Boolean(session),
  });
}
