import type { IntentView } from '@/lib/api';

/** Where an intent stands, for a status label. */
export interface IntentStatus {
  label: string;
  className: string;
}

const BASE = 'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium';

/**
 * An intent is confirmed when its current version is the confirmed one,
 * changed since it was confirmed when edited afterwards, and otherwise needs
 * the user's answers or review.
 */
export function intentStatusOf(intent: IntentView): IntentStatus {
  if (intent.confirmedSeq === intent.head.seq) return { label: 'Confirmed', className: `${BASE} bg-success/15 text-success` };
  if (intent.confirmedSeq !== null) return { label: 'Changed since confirmed', className: `${BASE} bg-warning/15 text-warning` };
  if (intent.gaps.length === 0) return { label: 'Ready to confirm', className: `${BASE} bg-brand/15 text-text-strong` };
  return { label: 'Needs your input', className: `${BASE} bg-surface-2 text-text-muted` };
}
