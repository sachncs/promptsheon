'use client';

import { useState } from 'react';
import { Download, FileSearch, Filter } from 'lucide-react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { evidenceApi, getErrorMessage, type EvidenceRecord, workspaceApi } from '@/lib/api';
import { exportPageFileName, saveExportDownload } from '@/lib/export-download';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill } from '@/components/brand/status-pill';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Button } from '@/components/ui/button';

const eventOptions = [
  { value: 'all', label: 'All events' },
  { value: 'execution.started', label: 'Execution started' },
  { value: 'execution.completed', label: 'Execution completed' },
  { value: 'execution.failed', label: 'Execution failed' },
  { value: 'model.called', label: 'Model called' },
  { value: 'tool.called', label: 'Tool called' },
  { value: 'error.observed', label: 'Error observed' },
];

/** Records per export page: the server's largest page, as the CLI requests. */
const EXPORT_PAGE_SIZE = 500;
const EXPORT_FILE_NAME = 'promptsheon-evidence.json';

/** The selection an export was started with; every later page of that export uses it. */
interface ExportFilters {
  eventType?: string;
  workspaceId?: string;
}

/** Where a paged export stands after the last page the user saved. */
interface ExportProgress {
  filters: ExportFilters;
  pagesSaved: number;
  recordsSaved: number;
  lastFile: string;
  /** Cursor of the next page, or null when every page has been saved. */
  nextCursor: string | null;
}

/** One export page request: page 1 starts an export, later pages continue it by cursor with its filters. */
interface ExportPageRequest {
  filters: ExportFilters;
  page: number;
  cursor: string | null;
  previous: ExportProgress | null;
}

export default function EvidencePage() {
  const session = useRequireSession();
  const [eventType, setEventType] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const workspaces = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => workspaceApi.list(1, 100).then((response) => response.data),
    enabled: Boolean(session),
  });
  const evidence = useInfiniteQuery({
    queryKey: ['evidence', { eventType, workspaceId }],
    queryFn: ({ pageParam }) => evidenceApi.list({
      limit: 100,
      ...(pageParam ? { cursor: pageParam } : {}),
      ...(eventType ? { eventType } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    }).then((r) => r.data),
    initialPageParam: null as string | null,
    // The server's cursor, not the last timestamp: records sharing a timestamp across a page break are kept.
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(session),
    refetchInterval: 15_000,
  });
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  // Pages are saved one per click rather than all at once: each download is then a
  // user gesture (browsers block or prompt for a burst of automatic downloads), a
  // large organization's thousands of pages are not forced on the user, and a failed
  // page leaves a clear point to continue from. Each page keeps its own .sig.
  const exportMutation = useMutation({
    mutationFn: (request: ExportPageRequest) => evidenceApi.export({
      limit: EXPORT_PAGE_SIZE,
      ...request.filters,
      ...(request.cursor ? { cursor: request.cursor } : {}),
    }),
    onSuccess: ({ document, download }, request) => {
      const lastFile = exportPageFileName(EXPORT_FILE_NAME, request.page);
      saveExportDownload(download, lastFile);
      setExportProgress({
        filters: request.filters,
        pagesSaved: request.page,
        recordsSaved: (request.previous?.recordsSaved ?? 0) + document.items.length,
        lastFile,
        nextCursor: document.nextCursor ?? null,
      });
    },
  });
  const startExport = () => {
    setExportProgress(null);
    exportMutation.mutate({ filters: { ...(eventType ? { eventType } : {}), ...(workspaceId ? { workspaceId } : {}) }, page: 1, cursor: null, previous: null });
  };
  const continueExport = (progress: ExportProgress) => {
    exportMutation.mutate({ filters: progress.filters, page: progress.pagesSaved + 1, cursor: progress.nextCursor, previous: progress });
  };

  if (!session) return null;
  if (workspaces.isError) return <QueryError message={workspaces.error} onRetry={() => void workspaces.refetch()} />;
  if (evidence.isError) return <QueryError message={evidence.error} onRetry={() => void evidence.refetch()} />;

  const pages = evidence.data?.pages ?? [];
  const items = pages.flatMap((page) => page.items);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Observability"
        title="Evidence"
        subtitle="Immutable, redacted decision records across your organisation. Trace every execution from admission to outcome."
        actions={
          <Button variant="outline" size="sm" onClick={startExport} disabled={evidence.isPending || exportMutation.isPending}>
            <Download className="mr-1.5 h-3.5 w-3.5" /> {exportMutation.isPending ? 'Exporting…' : 'Export JSON'}
          </Button>
        }
      />
      {exportMutation.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          <span>
            {exportMutation.variables.page === 1
              ? 'The evidence export could not be generated. Try again.'
              : `Page ${exportMutation.variables.page} of the evidence export could not be downloaded; the ${exportMutation.variables.page - 1} page(s) already saved are intact.`}
            {/* Why it failed, such as a database still busy after the client's retries or a signature naming no key. */}
            {' '}{getErrorMessage(exportMutation.error, '')}
          </span>
          {exportMutation.variables.previous ? (
            <Button variant="outline" size="sm" onClick={() => exportMutation.variables.previous && continueExport(exportMutation.variables.previous)}>
              Retry page {exportMutation.variables.page}
            </Button>
          ) : null}
        </div>
      ) : exportProgress ? (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-success/30 bg-success/5 px-4 py-3 text-sm text-success">
          {exportProgress.nextCursor ? (
            <>
              <span>
                Saved page {exportProgress.pagesSaved} as {exportProgress.lastFile} ({exportProgress.recordsSaved} records so far). Older records remain:
                download the next page, or run &quot;promptsheon evidence export &lt;file&gt;&quot; to save every page at once. Each page verifies with its own .sig.
              </span>
              <Button variant="outline" size="sm" onClick={() => continueExport(exportProgress)} disabled={exportMutation.isPending}>
                {exportMutation.isPending ? 'Downloading…' : `Download page ${exportProgress.pagesSaved + 1}`}
              </Button>
            </>
          ) : (
            <span>
              {exportProgress.pagesSaved === 1
                ? `Evidence export downloaded: ${exportProgress.recordsSaved} records.`
                : `Evidence export complete: ${exportProgress.recordsSaved} records in ${exportProgress.pagesSaved} pages, the last saved as ${exportProgress.lastFile}.`}
            </span>
          )}
        </div>
      ) : null}

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Evidence timeline"
          description={evidence.data ? `${items.length} record(s) loaded in the current view.` : 'Loading immutable records…'}
          actions={
            <div className="flex items-center gap-2">
              <Filter className="h-3.5 w-3.5 text-text-subtle" aria-hidden="true" />
              <ThemedSelect
                value={workspaceId || 'all'}
                onValueChange={(value) => setWorkspaceId(value === 'all' ? '' : value)}
                options={[{ value: 'all', label: 'All workspaces' }, ...(workspaces.data ?? []).map((workspace) => ({ value: workspace.id, label: workspace.name }))]}
                ariaLabel="Filter evidence by workspace"
              />
              <ThemedSelect value={eventType || 'all'} onValueChange={(value) => setEventType(value === 'all' ? '' : value)} options={eventOptions} ariaLabel="Filter evidence by event type" />
            </div>
          }
        />
        {evidence.isPending ? (
          <div className="px-5 py-12 text-sm text-text-muted" aria-busy="true">Loading evidence…</div>
        ) : items.length === 0 ? (
          <EmptyState
            className="m-5 border-0 bg-transparent shadow-none p-12"
            icon={FileSearch}
            title="No evidence yet"
            description="Run a capability or choose another event filter. Redaction happens before evidence is persisted."
          />
        ) : (
          <ul className="divide-y divide-border-subtle">
            {items.map((item) => <EvidenceRow key={item.id} item={item} />)}
          </ul>
        )}
        {evidence.hasNextPage ? (
          <div className="border-t border-border-subtle px-5 py-3">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void evidence.fetchNextPage()}
              disabled={evidence.isFetchingNextPage}
            >
              {evidence.isFetchingNextPage ? 'Loading older records…' : 'Load older records'}
            </Button>
          </div>
        ) : null}
      </Surface>
    </div>
  );
}

function EvidenceRow({ item }: { item: EvidenceRecord }) {
  const status = item.eventType.endsWith('failed') || item.eventType === 'error.observed' ? 'error' : 'active';
  return (
    <li className="px-5 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill kind={status} label={item.eventType} />
        {item.executionId ? <span className="font-mono text-xs text-text-muted">execution:{item.executionId.slice(0, 12)}…</span> : null}
        {item.stepId ? <span className="font-mono text-xs text-text-muted">step:{item.stepId}</span> : null}
        <time className="ml-auto text-xs text-text-subtle" dateTime={item.occurredAt}>{new Date(item.occurredAt).toLocaleString()}</time>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-text-subtle">
        <span>retention: {item.retentionClass}</span>
        <span>·</span>
        <span className="font-mono">hash:{item.payloadHash.slice(0, 16)}…</span>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-text-muted hover:text-text-default">View redacted payload</summary>
        <pre tabIndex={0} className="mt-1 max-h-40 overflow-auto rounded-md bg-surface-0 p-2 font-mono text-[11px] leading-relaxed text-text-default">{JSON.stringify(item.payload, null, 2)}</pre>
      </details>
    </li>
  );
}
