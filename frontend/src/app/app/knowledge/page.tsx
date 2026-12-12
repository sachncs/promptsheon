'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, TriangleAlert } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { knowledgeApi, type ConceptSummary } from '@/lib/api';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { Input } from '@/components/ui/input';
import { ConceptBadges } from '@/components/knowledge/concept-badges';
import { ConceptDetail, KNOWLEDGE_QUERY_KEY } from '@/components/knowledge/concept-detail';
import { ConceptForm, CurateForm } from '@/components/knowledge/knowledge-forms';
import { AskKnowledge } from '@/components/knowledge/ask-knowledge';
import { cn } from '@/lib/utils';

type StatusFilter = 'all' | ConceptSummary['status'];
const STATUS_FILTERS: StatusFilter[] = ['all', 'draft', 'stable', 'deprecated'];

export default function KnowledgePage() {
  const session = useRequireSession();
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const concepts = useQuery({ queryKey: [...KNOWLEDGE_QUERY_KEY, 'list'], queryFn: knowledgeApi.list, enabled: Boolean(session) });

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (concepts.data?.items ?? []).filter((concept) =>
      (status === 'all' || concept.status === status)
      && (!needle || concept.id.includes(needle) || concept.title.toLowerCase().includes(needle)));
  }, [concepts.data, filter, status]);

  if (!session) return null;
  if (concepts.isError) return <QueryError message={concepts.error} onRetry={() => void concepts.refetch()} />;
  const items = concepts.data?.items ?? [];
  const drafts = items.filter((concept) => concept.status === 'draft').length;
  const errors = (concepts.data?.ontologyIssues ?? []).filter((issue) => issue.severity === 'error');

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Build"
        title="Knowledge"
        subtitle="Facts your agents look up while they run, through the knowledge.search, knowledge.read and knowledge.browse tools. Stored as Open Knowledge Format concepts with provenance, review and freshness."
      />
      {errors.length > 0 ? (
        <div role="alert" className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <ul>{errors.map((issue) => <li key={`${issue.path}:${issue.message}`}><span className="font-mono">{issue.path}</span>: {issue.message}</li>)}</ul>
        </div>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Surface padded={false}>
          <SurfaceHeader className="px-5 pt-5" title="Concepts" description={`${items.length} concept${items.length === 1 ? '' : 's'}${drafts ? ` · ${drafts} awaiting review` : ''}`} />
          <div className="flex flex-wrap gap-2 px-5 pb-3">
            <Input aria-label="Filter concepts" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter by title or ID" className="min-w-40 flex-1" />
            <div role="group" aria-label="Filter by status" className="flex gap-1">
              {STATUS_FILTERS.map((value) => (
                <button key={value} type="button" aria-pressed={status === value} onClick={() => setStatus(value)}
                  className={cn('rounded-md border px-2 py-1 text-xs capitalize', status === value ? 'border-brand bg-brand/10 text-text-strong' : 'border-border-subtle text-text-muted hover:text-text-default')}>
                  {value}
                </button>
              ))}
            </div>
          </div>
          {visible.length === 0 ? (
            <EmptyState className="m-5 border-0 bg-transparent p-10 shadow-none" icon={BookOpen} title={items.length === 0 ? 'No knowledge yet' : 'No concepts match'} description={items.length === 0 ? 'Curate a document or add a concept below.' : 'Change the filter to see more concepts.'} />
          ) : (
            <ul className="max-h-[32rem] divide-y divide-border-subtle overflow-y-auto">
              {visible.map((concept) => (
                <li key={concept.id}>
                  <button type="button" onClick={() => setSelected(concept.id)} aria-current={selected === concept.id}
                    className={cn('w-full space-y-1.5 px-5 py-3 text-left hover:bg-surface-2', selected === concept.id && 'bg-surface-2')}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-medium text-text-strong">{concept.title}</span>
                      <span className="shrink-0 text-xs text-text-subtle">{concept.type}</span>
                    </div>
                    <div className="truncate font-mono text-xs text-text-muted">{concept.id}</div>
                    <ConceptBadges concept={concept} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Surface>
        <Surface>
          {selected ? <ConceptDetail conceptId={selected} onOpen={setSelected} /> : <p className="text-sm text-text-muted">Select a concept to see its facts, sources and relations.</p>}
        </Surface>
      </div>
      <AskKnowledge onOpen={setSelected} />
      <CurateForm onCurated={(id) => { if (id) setSelected(id); }} />
      <ConceptForm onSaved={setSelected} />
    </div>
  );
}
