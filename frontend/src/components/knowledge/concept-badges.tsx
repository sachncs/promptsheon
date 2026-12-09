import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import type { ConceptSummary } from '@/lib/api';

const STATUS_KIND: Record<ConceptSummary['status'], StatusKind> = { draft: 'draft', stable: 'active', deprecated: 'rejected' };
const TRUST_KIND: Record<ConceptSummary['trustTier'], StatusKind> = { 'human-reviewed': 'approved', 'machine-confirmed': 'pending', unverified: 'warning' };

/** Lifecycle, trust tier and freshness of a concept, as agents weigh them. */
export function ConceptBadges({ concept }: { concept: Pick<ConceptSummary, 'status' | 'trustTier' | 'stale'> }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      <StatusPill kind={STATUS_KIND[concept.status]} label={concept.status} />
      <StatusPill kind={TRUST_KIND[concept.trustTier]} label={concept.trustTier} />
      {concept.stale ? <StatusPill kind="warning" label="stale" /> : null}
    </div>
  );
}
