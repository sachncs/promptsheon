'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FlaskConical } from 'lucide-react';
import { evalApi } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { FreshStartNote } from '@/components/eval/fresh-start-note';
import { EvalRunDataset, EvalRunRelease } from '@/components/eval/eval-run-subject';
import { NewEvalRunDialog } from '@/components/eval/new-eval-run-dialog';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';

export default function EvalListPage() {
  const session = useRequireSession();
  const router = useRouter();
  const evals = useQuery({
    queryKey: ['eval-runs'],
    queryFn: () => evalApi.list().then((r) => r.data),
    enabled: Boolean(session),
  });
  const rows = Array.isArray(evals.data) ? evals.data : [];

  if (evals.isError) return <QueryError message={evals.error} onRetry={() => void evals.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Quality"
        title="Evaluation engine"
        subtitle="Run datasets, score with deterministic or LLM-judge scorers, gate releases on thresholds, detect regressions."
        actions={<NewEvalRunDialog />}
      />

      {rows.length === 0 ? (
        <EmptyState
          icon={FlaskConical}
          title="No eval runs yet"
          description="Create a dataset and trigger a release-scoped run. Pass/fail thresholds gate activation."
          action={<NewEvalRunDialog triggerLabel="Start an eval run" variant="outline" />}
        />
      ) : (
        <Surface padded={false}>
          <SurfaceHeader className="px-5 pt-5" title={`${rows.length} runs`} description="Across every workspace in this organisation" />
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => { router.push(`/app/eval/${r.id}`); }}
            columns={[
              {
                key: 'run',
                header: 'Run',
                // A link, so the run opens from the keyboard too; the row click is a mouse shortcut.
                render: (r) => (
                  <Link href={`/app/eval/${r.id}`} className="font-mono text-xs text-brand-highlight hover:underline">
                    {r.id.slice(0, 8)}…
                  </Link>
                ),
              },
              { key: 'release', header: 'Release', render: (r) => <EvalRunRelease run={r} /> },
              { key: 'dataset', header: 'Dataset', render: (r) => <EvalRunDataset run={r} /> },
              {
                key: 'scorer',
                header: 'Scorer',
                // A suite's dataset run was graded by the suite, so it names and links it.
                render: (r) => r.source === 'suite' && r.suiteId && r.suiteName ? (
                  <Link href={`/app/eval/suites/${r.suiteId}`} className="text-sm text-brand-highlight hover:underline">Suite {r.suiteName}</Link>
                ) : r.scorer,
              },
              { key: 'score', header: 'Score', render: (r) => `${(r.score * 100).toFixed(0)}%` },
              {
                key: 'state',
                header: 'Status',
                render: (r) => (
                  <div className="space-y-1">
                    <StatusPill kind={statusKindOf(r.status, 'pending')} />
                    <FreshStartNote reason={r.freshStartReason} />
                  </div>
                ),
              },
              { key: 'started', header: 'Started', render: (r) => new Date(r.startedAt).toLocaleString() },
            ]}
          />
        </Surface>
      )}
    </div>
  );
}
