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

/**
 * A dataset by name, marked when it is sealed (its results are for admins only); a null name is a
 * deleted dataset. With `href` the name links to the dataset.
 */
export function DatasetLabel({ name, sealed, href }: { name: string | null; sealed: boolean; href?: string | undefined }) {
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm">
      {name !== null && href !== undefined ? (
        <Link href={href} className="text-brand-highlight hover:underline">{name}</Link>
      ) : (
        <span className={name === null ? 'text-text-muted' : 'text-text-default'}>{name ?? 'Deleted dataset'}</span>
      )}
      {sealed ? (
        <Badge variant="outline" title={SEALED_DATASET_EXPLANATION}>
          <Lock className="mr-1 size-3" aria-hidden="true" />Sealed
        </Badge>
      ) : null}
    </span>
  );
}

/** The dataset a listed eval run scored, by name, marked when it is sealed. */
export function EvalRunDataset({ run }: { run: EvalRunListItem }) {
  return <DatasetLabel name={run.datasetName} sealed={run.datasetSealed} />;
}
