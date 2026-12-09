'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Sparkles, Plus } from 'lucide-react';
import { KnowledgeConceptInputSchema } from '@promptsheon/shared/validation';
import { knowledgeApi } from '@/lib/api';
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

/** Hand a document to the curator agent, which proposes draft concepts from it. */
export function CurateForm({ onCurated }: { onCurated: (firstDraftId: string | null) => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [title, setTitle] = useState('');
  const [resource, setResource] = useState('');
  const [text, setText] = useState('');
  const curate = useMutation({
    mutationFn: () => knowledgeApi.curate({ title: title.trim(), text, ...(resource.trim() ? { resource: resource.trim() } : {}) }),
    onSuccess: async (result) => {
      setTitle(''); setResource(''); setText('');
      toast({ title: `${result.drafts.length} draft concept${result.drafts.length === 1 ? '' : 's'} proposed`, description: 'Review and verify them before agents can read them.', variant: 'success' });
      await queryClient.invalidateQueries({ queryKey: KNOWLEDGE_QUERY_KEY });
      onCurated(result.drafts[0]?.id ?? null);
    },
    onError: (error: unknown) => toast({ title: 'Could not curate the document', description: getErrorMessage(error), variant: 'destructive' }),
  });
  return (
    <Surface>
      <SurfaceHeader title="Curate a document" description="The curator agent reads the document, looks up what the knowledge base already holds, and proposes linked draft concepts. Nothing it writes reaches agents until someone verifies it." />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Title" htmlFor="curate-title" required><Input id="curate-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Refund policy 2027" /></Field>
        <Field label="Source URL" htmlFor="curate-resource" hint="Recorded as each concept's provenance."><Input id="curate-resource" value={resource} onChange={(event) => setResource(event.target.value)} placeholder="https://docs.example.com/refunds" /></Field>
        <Field label="Document text" htmlFor="curate-text" required className="sm:col-span-2"><Textarea id="curate-text" value={text} onChange={(event) => setText(event.target.value)} rows={8} placeholder="Paste the policy, product sheet or runbook…" /></Field>
      </div>
      <div className="mt-4">
        <Button onClick={() => curate.mutate()} disabled={curate.isPending || !title.trim() || !text.trim()}>
          <Sparkles className="h-4 w-4" aria-hidden="true" />
          {curate.isPending ? 'Curating…' : 'Propose concepts'}
        </Button>
      </div>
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
