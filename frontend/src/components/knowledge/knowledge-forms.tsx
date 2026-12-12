'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles, Plus } from 'lucide-react';
import { KnowledgeConceptInputSchema } from '@promptsheon/shared/validation';
import { knowledgeApi } from '@/lib/api';
import { curatedDraftsOf, isJobActive, JOB_POLL_MS, modelTaskApi, type ModelTask } from '@/lib/background-runs-api';
import { BackgroundJobStatus } from '@/components/brand/background-job';
import { getErrorMessage } from '@/lib/errors';
import { useToast } from '@/components/brand/toast';
import { Field } from '@/components/brand/field';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { KNOWLEDGE_QUERY_KEY } from './concept-detail';

/** Split a comma-separated field into trimmed, non-empty values. */
function listOf(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

const CURATION_KEY = ['model-tasks', 'knowledge-curation'] as const;

/** What a running curation is doing: the model calls it made so far. */
function curationActivity(task: ModelTask): string {
  const { modelCalls, spentUsd } = task.progress;
  if (modelCalls === 0) return 'Reading the document';
  return `${modelCalls} model call${modelCalls === 1 ? '' : 's'} made, $${spentUsd.toFixed(4)} spent`;
}

/**
 * Hand a document to the curator agent, which proposes draft concepts from
 * it. The curation is a server-side job: it carries on if the page is left,
 * and reopening the page shows the person's newest curation with a way to
 * cancel it while it goes.
 */
export function CurateForm({ onCurated }: { onCurated: (firstDraftId: string | null) => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [title, setTitle] = useState('');
  const [resource, setResource] = useState('');
  const [text, setText] = useState('');
  const latest = useQuery({
    queryKey: CURATION_KEY,
    queryFn: () => modelTaskApi.latest(['knowledge-curation']),
    refetchInterval: (query) => (isJobActive(query.state.data) ? JOB_POLL_MS : false),
  });
  const task = latest.data ?? null;
  const active = isJobActive(task);
  const curate = useMutation({
    mutationFn: () => modelTaskApi.curate({ title: title.trim(), text, ...(resource.trim() ? { resource: resource.trim() } : {}) }),
    onSuccess: (started) => {
      setTitle(''); setResource(''); setText('');
      queryClient.setQueryData(CURATION_KEY, started);
    },
    onError: (error: unknown) => toast({ title: 'Could not curate the document', description: getErrorMessage(error), variant: 'destructive' }),
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => modelTaskApi.cancel(jobId),
    onSuccess: (cancelled) => queryClient.setQueryData(CURATION_KEY, cancelled),
    onSettled: () => queryClient.invalidateQueries({ queryKey: CURATION_KEY }),
  });
  // Announce each curation once as it completes, whether it was started on this page load or before it.
  const announced = useRef<string | null>(null);
  const seenActive = useRef<string | null>(null);
  useEffect(() => {
    if (!task) return;
    if (isJobActive(task)) {
      seenActive.current = task.jobId;
      return;
    }
    if (task.state !== 'completed' || announced.current === task.jobId || seenActive.current !== task.jobId) return;
    announced.current = task.jobId;
    try {
      const drafts = curatedDraftsOf(task);
      toast({ title: `${drafts.length} draft concept${drafts.length === 1 ? '' : 's'} proposed`, description: 'Review and verify them before agents can read them.', variant: 'success' });
      void queryClient.invalidateQueries({ queryKey: KNOWLEDGE_QUERY_KEY });
      onCurated(drafts[0]?.id ?? null);
    } catch (error) {
      toast({ title: 'Could not read the curation', description: getErrorMessage(error), variant: 'destructive' });
    }
  }, [task, toast, queryClient, onCurated]);
  return (
    <Surface>
      <SurfaceHeader title="Curate a document" description="The curator agent reads the document, looks up what the knowledge base already holds, and proposes linked draft concepts. Nothing it writes reaches agents until someone verifies it." />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Title" htmlFor="curate-title" required><Input id="curate-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Refund policy 2027" /></Field>
        <Field label="Source URL" htmlFor="curate-resource" hint="Recorded as each concept's provenance."><Input id="curate-resource" value={resource} onChange={(event) => setResource(event.target.value)} placeholder="https://docs.example.com/refunds" /></Field>
        <Field label="Document text" htmlFor="curate-text" required className="sm:col-span-2"><Textarea id="curate-text" value={text} onChange={(event) => setText(event.target.value)} rows={8} placeholder="Paste the policy, product sheet or runbook…" /></Field>
      </div>
      <div className="mt-4">
        <Button onClick={() => { cancel.reset(); curate.mutate(); }} disabled={curate.isPending || active || !title.trim() || !text.trim()}>
          <Sparkles className="h-4 w-4" aria-hidden="true" />
          {curate.isPending || active ? 'Curating…' : 'Propose concepts'}
        </Button>
      </div>
      {latest.isError ? <p role="alert" className="mt-3 text-sm text-destructive">Unable to read your last curation: {getErrorMessage(latest.error)}</p> : null}
      {task ? (
        <div className="mt-3">
          <BackgroundJobStatus
            job={task}
            noun="curation"
            activity={curationActivity(task)}
            failure={task.failure?.message ?? null}
            cancelling={cancel.isPending}
            cancelError={cancel.isError ? getErrorMessage(cancel.error) : null}
            onCancel={() => cancel.mutate(task.jobId)}
          />
        </div>
      ) : null}
    </Surface>
  );
}

const EMPTY_FIELDS = { id: '', type: '', title: '', description: '', aliases: '', body: '' };

/** Author a concept by hand. A member's new concept is saved as a draft. */
export function ConceptForm({ onSaved }: { onSaved: (id: string) => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [fields, setFields] = useState(EMPTY_FIELDS);
  const set = (key: keyof typeof EMPTY_FIELDS) => (event: { target: { value: string } }) => setFields((current) => ({ ...current, [key]: event.target.value }));
  const parsed = KnowledgeConceptInputSchema.safeParse({
    id: fields.id.trim(),
    type: fields.type.trim(),
    title: fields.title.trim(),
    description: fields.description.trim(),
    aliases: listOf(fields.aliases),
    body: fields.body,
  });
  const idError = fields.id.trim() && !parsed.success ? parsed.error.issues.find((issue) => issue.path[0] === 'id')?.message : undefined;
  const save = useMutation({
    mutationFn: () => {
      if (!parsed.success) throw new Error('Fill in an ID, a type and a title.');
      return knowledgeApi.save(parsed.data, 0);
    },
    onSuccess: async (saved) => {
      setFields(EMPTY_FIELDS);
      toast({ title: 'Concept saved', description: saved.status === 'draft' ? 'Saved as a draft for an admin to verify.' : 'Agents can read it now; it is unverified until reviewed.', variant: 'success' });
      await queryClient.invalidateQueries({ queryKey: KNOWLEDGE_QUERY_KEY });
      onSaved(saved.id);
    },
    onError: (error: unknown) => toast({ title: 'Could not save the concept', description: getErrorMessage(error), variant: 'destructive' }),
  });
  return (
    <Surface>
      <SurfaceHeader title="Add a concept" description="Concept IDs are paths that group knowledge by kind, such as policies/refunds or glossary/chargeback." />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Concept ID" htmlFor="concept-id" required error={idError}><Input id="concept-id" value={fields.id} onChange={set('id')} placeholder="policies/refunds" /></Field>
        <Field label="Type" htmlFor="concept-type" required><Input id="concept-type" value={fields.type} onChange={set('type')} placeholder="Policy" /></Field>
        <Field label="Title" htmlFor="concept-title" required><Input id="concept-title" value={fields.title} onChange={set('title')} placeholder="Refund policy" /></Field>
        <Field label="Description" htmlFor="concept-description" className="sm:col-span-2"><Input id="concept-description" value={fields.description} onChange={set('description')} placeholder="When customers can get their money back." /></Field>
        <Field label="Aliases" htmlFor="concept-aliases" hint="Comma-separated other names."><Input id="concept-aliases" value={fields.aliases} onChange={set('aliases')} placeholder="refunds, money back" /></Field>
        <Field label="Facts" htmlFor="concept-body" className="sm:col-span-3"><Textarea id="concept-body" value={fields.body} onChange={set('body')} rows={5} placeholder="State the facts exactly: numbers, conditions, exceptions." /></Field>
      </div>
      <div className="mt-4">
        <Button onClick={() => save.mutate()} disabled={save.isPending || !parsed.success}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {save.isPending ? 'Saving…' : 'Save concept'}
        </Button>
      </div>
    </Surface>
  );
}
