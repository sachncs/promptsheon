'use client';

import * as React from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, ListChecks, Lock, Pencil, Trash2 } from 'lucide-react';
import { ApiError, datasetApi, type Dataset, type DatasetCase } from '@/lib/api';
import { expectedView } from '@/lib/dataset-cases';
import { getErrorMessage } from '@/lib/errors';
import { useToast } from '@/components/brand/toast';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';

/** Cases shown per page. */
const CASE_PAGE_SIZE = 20;

/** The query key of a dataset's cases, for whoever adds, edits or removes one. */
export function datasetCasesKey(datasetId: string): readonly unknown[] {
  return ['dataset-cases', datasetId];
}

/**
 * The cases of one dataset, in order, each editable (through `onEdit`, which
 * opens the case form on it) and removable. A sealed dataset's cases are for
 * admins only: anyone else is told so instead of seeing them.
 */
export function DatasetCases({ dataset, onEdit }: { dataset: Dataset; onEdit: (item: DatasetCase) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [page, setPage] = React.useState(1);
  const cases = useQuery({
    queryKey: [...datasetCasesKey(dataset.id), page],
    queryFn: () => datasetApi.getCases(dataset.id, page, CASE_PAGE_SIZE),
    placeholderData: keepPreviousData,
    retry: (count, error) => !(error instanceof ApiError && error.code === 'DATASET_SEALED') && count < 2,
  });
  const removeCase = useMutation({
    mutationFn: (caseId: string) => datasetApi.deleteCase(dataset.id, caseId),
    onSuccess: () => {
      // Removing the only case of a page leaves it empty: show the page before it.
      if (page > 1 && (cases.data?.data.length ?? 0) <= 1) setPage(page - 1);
      void qc.invalidateQueries({ queryKey: datasetCasesKey(dataset.id) });
      toast({ title: 'Case removed', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Remove failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const sealedFromReader = cases.error instanceof ApiError && cases.error.code === 'DATASET_SEALED';
  const total = cases.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / CASE_PAGE_SIZE));

  return (
    <Surface padded={false}>
      <SurfaceHeader
        className="px-5 pt-5"
        title={`Cases of ${dataset.name}`}
        description={sealedFromReader ? 'Sealed dataset' : `${total} case${total === 1 ? '' : 's'}`}
      />
      {sealedFromReader ? (
        <EmptyState
          icon={Lock}
          title="Cases hidden"
          description="This dataset is sealed: its cases are visible to admins only, so the people who build the agent cannot tune it to the test."
          className="m-5 border-0 bg-transparent shadow-none p-10"
        />
      ) : cases.isError ? (
        <div className="p-5"><QueryError message={cases.error} onRetry={() => void cases.refetch()} /></div>
      ) : cases.isPending ? (
        <p className="p-5 text-sm text-text-muted" aria-busy="true">Loading cases…</p>
      ) : cases.data.data.length === 0 ? (
        <EmptyState
          icon={ListChecks}
          title="No cases yet"
          description="Add one below: the inputs the agent is run on and the answer it should give."
          className="m-5 border-0 bg-transparent shadow-none p-10"
        />
      ) : (
        <DataTable
          className="rounded-none border-0 border-t border-border-subtle"
          rows={cases.data.data}
          rowKey={(c) => c.id}
          columns={[
            { key: 'seq', header: '#', render: (c) => c.seq },
            { key: 'inputs', header: 'Inputs', render: (c) => <code className="break-all font-mono text-xs">{c.inputs}</code> },
            {
              key: 'expected',
              header: 'Expected',
              render: (c) => {
                const view = expectedView(c.expected);
                return view.kind === 'text'
                  ? <span className="break-words">{view.text}</span>
                  : <code className="break-all font-mono text-xs">{view.text}</code>;
              },
            },
            { key: 'description', header: 'Description', render: (c) => c.description || '—' },
            {
              key: 'actions',
              header: '',
              render: (c) => (
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="outline" onClick={() => onEdit(c)} aria-label={`Edit case ${c.seq}`}>
                    <Pencil className="mr-1 size-3" aria-hidden="true" />
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={removeCase.isPending}
                    onClick={() => removeCase.mutate(c.id)}
                    aria-label={`Remove case ${c.seq}`}
                  >
                    <Trash2 className="mr-1 size-3" aria-hidden="true" />
                    Remove
                  </Button>
                </div>
              ),
            },
          ]}
        />
      )}
      {totalPages > 1 ? (
        <nav aria-label="Case pages" className="flex items-center justify-between border-t border-border-subtle p-4 text-sm text-text-muted">
          <span>Page {page} of {totalPages}</span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}><ChevronLeft className="h-4 w-4" /> Previous</Button>
            <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((current) => current + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
          </div>
        </nav>
      ) : null}
    </Surface>
  );
}
