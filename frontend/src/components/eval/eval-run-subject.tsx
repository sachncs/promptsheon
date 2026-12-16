import Link from 'next/link';
import { Lock } from 'lucide-react';
import type { EvalRunListItem } from '@/lib/api';
import { SEALED_DATASET_EXPLANATION } from '@/lib/dataset-cases';
import { Badge } from '@/components/ui/badge';

/** The release a listed eval run evaluated, by capability name and version, linking to the release. */
export function EvalRunRelease({ run, withCapability = true }: { run: EvalRunListItem; withCapability?: boolean }) {
  const label = `${withCapability ? `${run.capabilityName} ` : ''}v${run.releaseVersion} · ${run.releaseEnvironment}`;
  return (
    <Link href={`/app/releases/${encodeURIComponent(run.releaseId)}`} className="text-sm text-brand-highlight hover:underline">
      {label}
    </Link>
  );
}

/** The dataset a listed eval run scored, by name, marked when it is sealed (its results are for admins only). */
export function EvalRunDataset({ run }: { run: EvalRunListItem }) {
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm">
      <span className={run.datasetName === null ? 'text-text-muted' : 'text-text-default'}>{run.datasetName ?? 'Deleted dataset'}</span>
      {run.datasetSealed ? (
        <Badge variant="outline" title={SEALED_DATASET_EXPLANATION}>
          <Lock className="mr-1 size-3" aria-hidden="true" />Sealed
        </Badge>
      ) : null}
    </span>
  );
}
