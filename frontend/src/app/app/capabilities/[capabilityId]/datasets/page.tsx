'use client';

import * as React from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Lock, Plus, Save, Trash2 } from 'lucide-react';
import { datasetApi, executionApi, userApi, versionApi, type Dataset, type DatasetCase } from '@/lib/api';
import { caseDraft, DATASET_QUERY_PARAM, inputsTemplate, INPUTS_TEMPLATE_HINT, SEALED_DATASET_EXPLANATION, type CaseDraft, type CasePayload } from '@/lib/dataset-cases';
import { useRequireSession } from '@/hooks/use-session';
import { useToast } from '@/components/brand/toast';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { HashChip } from '@/components/brand/hash-chip';
import { EmptyState } from '@/components/brand/empty-state';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { QueryError } from '@/components/brand/query-error';
import { getErrorMessage } from '@/lib/errors';
import { CaseProposals } from '@/components/dataset/case-proposals';
import { DatasetCases, datasetCasesKey } from '@/components/dataset/dataset-cases';
import { Badge } from '@/components/ui/badge';

/** Datasets shown per page. */
const DATASET_PAGE_SIZE = 20;

export default function DatasetsPage() {
  // The page reads which dataset to open from its query string, which needs a suspense boundary.
  return (
    <React.Suspense fallback={<div className="p-6 text-sm text-text-muted">Loading…</div>}>
      <DatasetsView />
    </React.Suspense>
  );
}

function DatasetsView() {
  const params = useParams<{ capabilityId: string }>();
  const capabilityId = params.capabilityId;
  const session = useRequireSession();
  const qc = useQueryClient();
  const { toast } = useToast();

  const [page, setPage] = React.useState(1);
  const datasets = useQuery({
    queryKey: ['datasets', capabilityId, page],
    queryFn: () => datasetApi.list(capabilityId!, page, DATASET_PAGE_SIZE),
    enabled: Boolean(capabilityId) && Boolean(session),
    placeholderData: keepPreviousData,
  });

  const me = useQuery({ queryKey: ['me'], queryFn: () => userApi.me().then((r) => r.data), enabled: Boolean(session) });
  const isAdmin = me.data?.role === 'admin';

  const [name, setName] = React.useState('');
  const [sealed, setSealed] = React.useState(false);
  // Null until the person edits the field; until then it shows the template the agent's inputs suggest.
  const [editedInputs, setInputs] = React.useState<string | null>(null);
  const [expected, setExpected] = React.useState('');
  const [caseError, setCaseError] = React.useState<Extract<CaseDraft, { ok: false }> | null>(null);
  // A link to one dataset (`?dataset=<id>`, as the eval run page gives) opens the page on its cases.
  const [activeDatasetId, setActiveDatasetId] = React.useState<string | null>(useSearchParams().get(DATASET_QUERY_PARAM));
  const [caseDescription, setCaseDescription] = React.useState('');
  // The case the form is editing; null while it adds a new case.
  const [editingCase, setEditingCase] = React.useState<DatasetCase | null>(null);
  const inputsField = React.useRef<HTMLTextAreaElement>(null);

  // A new case starts from what the agent reads: its newest manifest's input schema, else the fields of its latest run.
  const versions = useQuery({
    queryKey: ['versions', capabilityId],
    queryFn: () => versionApi.list(capabilityId!).then((r) => r.data),
    enabled: Boolean(capabilityId) && Boolean(session),
  });
  const newestVersion = versions.data?.reduce<(typeof versions.data)[number] | undefined>((newest, v) => (!newest || v.version > newest.version ? v : newest), undefined);
  const latestRuns = useQuery({
    queryKey: ['executions', 'version', newestVersion?.id],
    queryFn: () => executionApi.list(newestVersion!.id).then((r) => r.data.items),
    enabled: Boolean(newestVersion),
  });
  const latestRun = latestRuns.data?.reduce<(typeof latestRuns.data)[number] | undefined>((newest, run) => (!newest || Date.parse(run.timestamp) > Date.parse(newest.timestamp) ? run : newest), undefined);
  const template = inputsTemplate(newestVersion?.manifest, latestRun?.inputs);
  const inputs = editedInputs ?? template.text;

  const createDataset = useMutation({
    mutationFn: () => datasetApi.create({ capabilityId: capabilityId!, name, ...(sealed ? { sealed: true } : {}) }),
    onSuccess: ({ data: dataset }) => {
      qc.invalidateQueries({ queryKey: ['datasets', capabilityId] });
      setName('');
      setSealed(false);
      chooseDataset(dataset.id);
      toast({ title: dataset.sealed ? 'Sealed dataset created' : 'Dataset created', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Create failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const deleteDataset = useMutation({
    mutationFn: (id: string) => datasetApi.delete(id),
    onSuccess: () => {
      // Deleting the only dataset of a page leaves it empty: show the page before it.
      if (page > 1 && (datasets.data?.data.length ?? 0) <= 1) setPage(page - 1);
      qc.invalidateQueries({ queryKey: ['datasets', capabilityId] });
      toast({ title: 'Dataset deleted', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Delete failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const resetCaseForm = () => {
    setEditingCase(null);
    setInputs(null);
    setExpected('');
    setCaseDescription('');
    setCaseError(null);
  };

  /** Shows `id`'s cases; a case being edited belongs to the dataset shown before, so its edit is dropped. */
  const chooseDataset = (id: string) => {
    if (id !== activeDatasetId) resetCaseForm();
    setActiveDatasetId(id);
  };

  /** Opens the case form on `item`, prefilled with the case exactly as stored. */
  const startEdit = (item: DatasetCase) => {
    setEditingCase(item);
    setInputs(item.inputs);
    setExpected(item.expected);
    setCaseDescription(item.description);
    setCaseError(null);
    inputsField.current?.scrollIntoView({ block: 'center' });
    inputsField.current?.focus();
  };

  const updateCase = useMutation({
    mutationFn: (edit: { caseId: string; payload: CasePayload }) => datasetApi.updateCase(activeDatasetId!, edit.caseId, edit.payload),
    onSuccess: ({ data: updated }) => {
      qc.invalidateQueries({ queryKey: datasetCasesKey(activeDatasetId!) });
      resetCaseForm();
      toast({ title: `Case ${updated.seq} updated`, variant: 'success' });
    },
    onError: (err) => toast({ title: 'Update case failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const addCase = useMutation({
    mutationFn: (payload: { inputs: string; expected: string; description?: string }) => datasetApi.addCase(activeDatasetId!, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: datasetCasesKey(activeDatasetId!) });
      setExpected('');
      setCaseDescription('');
      toast({ title: 'Case added', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Add case failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const submitCase = () => {
    const draft = caseDraft(inputs, expected, caseDescription);
    setCaseError(draft.ok ? null : draft);
    if (!draft.ok) return;
    if (editingCase) updateCase.mutate({ caseId: editingCase.id, payload: draft.payload });
    else addCase.mutate(draft.payload);
  };
  const savingCase = addCase.isPending || updateCase.isPending;

  const rows: Dataset[] = datasets.data?.data ?? [];
  const listedActive = rows.find((dataset) => dataset.id === activeDatasetId);
  // A linked dataset may be on another page of the list; it is read on its own then.
  const linkedDataset = useQuery({
    queryKey: ['dataset', activeDatasetId],
    queryFn: () => datasetApi.get(activeDatasetId!).then((r) => r.data),
    enabled: Boolean(activeDatasetId) && Boolean(session) && datasets.isSuccess && !listedActive,
  });
  const linkedActive = linkedDataset.data?.capabilityId === capabilityId ? linkedDataset.data : undefined;
  const activeDataset = listedActive ?? linkedActive;
  const total = datasets.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / DATASET_PAGE_SIZE));

  if (!session) return null;

  if (datasets.isError) {
    return <QueryError message={datasets.error} onRetry={() => void datasets.refetch()} />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Capability"
        title="Datasets"
        subtitle="Test cases for this capability: the inputs the agent is run on and the answer it should give. Releases are evaluated against every dataset."
      />

      <Surface>
        <SurfaceHeader title="Create dataset" description="Datasets scope eval cases to this capability." />
        <div className="flex items-end gap-3">
          <div className="flex-1">
            <label htmlFor="dataset-name" className="text-xs uppercase tracking-wider text-text-subtle">Name</label>
            <Input id="dataset-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="refund-suite" className="mt-2" />
          </div>
          <Button onClick={() => createDataset.mutate()} disabled={!name.trim() || createDataset.isPending}>
            <Plus className="mr-1.5 size-3.5" />
            {createDataset.isPending ? 'Creating…' : 'Create dataset'}
          </Button>
        </div>
        <div className="mt-3 space-y-1">
          <label htmlFor="dataset-sealed" className="flex items-center gap-2 text-sm text-text-default">
            <input
              id="dataset-sealed"
              type="checkbox"
              checked={sealed}
              disabled={!isAdmin}
              onChange={(e) => setSealed(e.target.checked)}
              aria-describedby="dataset-sealed-help"
            />
            Sealed (admins only)
          </label>
          <p id="dataset-sealed-help" className="text-xs text-text-muted">
            {SEALED_DATASET_EXPLANATION}{isAdmin ? '' : ' Only an admin can create one.'}
          </p>
        </div>
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Datasets" description={`${total} configured`} />
        {rows.length === 0 ? (
          <EmptyState
            icon={Plus}
            title="No datasets yet"
            description="Create one above, then choose it to see and add its cases."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => chooseDataset(r.id)}
            columns={[
              {
                key: 'name',
                header: 'Name',
                render: (r) => (
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); chooseDataset(r.id); }}
                      aria-pressed={r.id === activeDatasetId}
                      className="font-medium text-text-strong hover:underline"
                    >
                      {r.name}
                    </button>
                    {r.sealed ? (
                      <Badge variant="outline" title={SEALED_DATASET_EXPLANATION}>
                        <Lock className="mr-1 size-3" aria-hidden="true" />Sealed
                      </Badge>
                    ) : null}
                  </span>
                ),
              },
              {
                key: 'id',
                header: 'Identifier',
                render: (r) => <HashChip hash={r.id} />,
              },
              {
                key: 'created',
                header: 'Created',
                render: (r) => r.createdAt ? new Date(r.createdAt).toLocaleDateString() : '—',
              },
              {
                key: 'actions',
                header: '',
                render: (r) => (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={(e) => { e.stopPropagation(); deleteDataset.mutate(r.id); }}
                  >
                    <Trash2 className="mr-1 size-3" />
                    Delete
                  </Button>
                ),
              },
            ]}
          />
        )}
        {totalPages > 1 ? (
          <nav aria-label="Dataset pages" className="flex items-center justify-between border-t border-border-subtle p-4 text-sm text-text-muted">
            <span>Page {page} of {totalPages}</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}><ChevronLeft className="h-4 w-4" /> Previous</Button>
              <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((current) => current + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
            </div>
          </nav>
        ) : null}
      </Surface>

      {activeDataset && <DatasetCases key={activeDataset.id} dataset={activeDataset} onEdit={startEdit} />}

      {activeDataset && (
        <Surface>
          <SurfaceHeader
            title={editingCase ? `Edit case ${editingCase.seq} of ${activeDataset.name}` : `Add a case to ${activeDataset.name}`}
            description="Inputs are the JSON object the agent is run on. Expected is the answer it should give: plain text such as Paris, or JSON such as {&quot;city&quot;: &quot;Paris&quot;} when the agent answers in JSON."
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="dataset-case-inputs" className="text-xs uppercase tracking-wider text-text-subtle">Inputs (JSON object)</label>
              <Textarea id="dataset-case-inputs"
                ref={inputsField}
                value={inputs}
                onChange={(e) => setInputs(e.target.value)}
                aria-invalid={caseError?.field === 'inputs'}
                aria-describedby={caseError?.field === 'inputs' ? 'dataset-case-error dataset-case-inputs-hint' : 'dataset-case-inputs-hint'}
                placeholder={'{"question": "What is the capital of France?"}'}
                className="mt-2 min-h-32 font-mono text-xs"
                rows={6}
              />
              <p id="dataset-case-inputs-hint" className="mt-1 text-xs text-text-muted">{INPUTS_TEMPLATE_HINT[template.source]}</p>
            </div>
            <div>
              <label htmlFor="dataset-case-expected" className="text-xs uppercase tracking-wider text-text-subtle">Expected answer (text or JSON)</label>
              <Textarea id="dataset-case-expected"
                value={expected}
                onChange={(e) => setExpected(e.target.value)}
                aria-invalid={caseError?.field === 'expected'}
                aria-describedby={caseError?.field === 'expected' ? 'dataset-case-error' : undefined}
                placeholder="Paris"
                className="mt-2 min-h-32 font-mono text-xs"
                rows={6}
              />
            </div>
          </div>
          {caseError ? <p id="dataset-case-error" role="alert" className="mt-2 text-sm text-destructive">{caseError.message}</p> : null}
          <div className="mt-3">
            <label htmlFor="dataset-case-description" className="text-xs uppercase tracking-wider text-text-subtle">Description (optional)</label>
            <Input id="dataset-case-description"
              value={caseDescription}
              onChange={(e) => setCaseDescription(e.target.value)}
              placeholder="What does this case test?"
              className="mt-2"
            />
          </div>
          <div className="mt-4 flex items-center justify-end gap-2">
            {editingCase ? (
              <Button variant="outline" onClick={resetCaseForm} disabled={updateCase.isPending}>Cancel edit</Button>
            ) : null}
            <Button
              onClick={submitCase}
              disabled={!inputs.trim() || !expected.trim() || savingCase}
            >
              {editingCase ? <Save className="mr-1.5 size-3.5" /> : <Plus className="mr-1.5 size-3.5" />}
              {editingCase
                ? (updateCase.isPending ? 'Saving…' : 'Save case')
                : (addCase.isPending ? 'Adding…' : 'Add case')}
            </Button>
          </div>
        </Surface>
      )}

      {activeDatasetId && <CaseProposals datasetId={activeDatasetId} />}
    </div>
  );
}
