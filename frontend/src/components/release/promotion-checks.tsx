'use client';

import { useQuery } from '@tanstack/react-query';
import type { ReleasePromotionChecks } from '@promptsheon/shared/validation';
import { releaseApi } from '@/lib/api';
import { QueryError } from '@/components/brand/query-error';

/** TanStack Query key of a release's promotion checks; under `['release', id]`, so refreshing the release refreshes them. */
export function promotionChecksKey(releaseId: string): readonly ['release', string, 'promotion-checks'] {
  return ['release', releaseId, 'promotion-checks'];
}

/** The release's promotion gates as the server judges them now (`GET /api/releases/:id/promotion-checks`). */
export function usePromotionChecks(releaseId: string) {
  return useQuery({
    queryKey: promotionChecksKey(releaseId),
    queryFn: () => releaseApi.promotionChecks(releaseId),
    enabled: Boolean(releaseId),
  });
}

function CheckRow({ label, value, ready }: { label: string; value: string; ready: boolean }) {
  return (
    <li className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2">
      <span className="text-text-muted">{label}</span>
      <span className={ready ? 'font-medium text-success' : 'font-medium text-warning'}>
        <span className="sr-only">{ready ? 'Met: ' : 'Not met: '}</span>
        {value}
      </span>
    </li>
  );
}

function rows(checks: ReleasePromotionChecks) {
  return [
    {
      label: 'Approvals (not the maker)',
      value: `${checks.approvals.counted}/${checks.approvals.required}`,
      ready: checks.approvals.met,
    },
    ...(checks.evaluation.required
      ? [{ label: 'Passing evaluation', value: checks.evaluation.met ? 'passed' : 'required', ready: checks.evaluation.met }]
      : []),
    ...(checks.signature.required
      ? [{ label: 'Operator signature', value: checks.signature.met ? 'valid' : 'required', ready: checks.signature.met }]
      : []),
  ];
}

/**
 * The promotion checks a release must pass before it may be approved, canaried or activated, as
 * the server's gate judges them (counted approvals exclude the maker and anyone not currently an
 * approver or admin; a signature counts only once verified). When a gate is unmet, the refusal a
 * promotion would give is shown under the checks.
 */
export function PromotionChecks({ releaseId }: { releaseId: string }) {
  const checks = usePromotionChecks(releaseId);
  if (checks.isError) return <QueryError message={checks.error} onRetry={() => void checks.refetch()} />;
  if (!checks.data) return <p className="text-xs text-text-muted">Checking promotion gates…</p>;
  return (
    <div className="space-y-2">
      <ul className="grid gap-2 text-xs sm:grid-cols-3" aria-label="Promotion checks">
        {rows(checks.data).map((row) => <CheckRow key={row.label} {...row} />)}
      </ul>
      <p className="text-xs text-text-muted" aria-live="polite">
        {checks.data.blockedBy === null
          ? 'Every promotion check is met.'
          : `Waiting for: ${checks.data.blockedBy}.`}
      </p>
    </div>
  );
}
