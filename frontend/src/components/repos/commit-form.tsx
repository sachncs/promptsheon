'use client';

import { useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { GitPullRequest, Save } from 'lucide-react';
import { repoApi, getErrorMessage } from '@/lib/api';
import {
  DirectCommitFormSchema,
  commitMessageFor,
  proposeChange,
  proposeChangeFormSchema,
  proposeFailureMessage,
  suggestBranchName,
  type BranchProtection,
  type CommitFormValues,
} from '@/lib/repo-workflow';
import { Field, FieldGroup } from '@/components/brand/field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

const DEFAULT_PATH = 'prompts/main.md';
const DEFAULT_CONTENT = 'You are a careful assistant.';

/** Id of the form's content field, so a page can move focus there after filling the form in. */
export const COMMIT_CONTENT_FIELD_ID = 'repo-file-content';

/** Props of {@link CommitForm}. */
export interface CommitFormProps {
  repositoryId: string;
  /** The selected branch: committed to directly, or the target of the merge request when protected. */
  branch: string;
  protection: BranchProtection;
  /** Every branch name of the repository, so a new branch's name can be checked and suggested. */
  branchNames: readonly string[];
  /** Selects a branch on the page, e.g. the one created before a later step failed. */
  onSelectBranch: (name: string) => void;
  /**
   * A file to edit: each new value fills the path and content in. Pass a new object to fill the
   * form again, even with the same file. The content field's id is {@link COMMIT_CONTENT_FIELD_ID}.
   */
  prefill?: CommitFormPrefill | null | undefined;
}

/** A file the commit form is filled in with, for editing it. */
export interface CommitFormPrefill {
  path: string;
  content: string;
}

/**
 * Stage a file and save it. On a branch that takes direct commits the file is
 * staged and committed there. On a protected branch the server refuses direct
 * commits, so the form asks for a new branch and saves the change through a
 * merge request into the selected branch, then opens that merge request.
 */
export function CommitForm({ repositoryId, branch, protection, branchNames, onSelectBranch, prefill }: CommitFormProps) {
  const router = useRouter();
  const qc = useQueryClient();
  const proposing = protection.movesOnlyByMerge;
  const existing = useMemo(() => new Set(branchNames), [branchNames]);
  const schema = useMemo(
    () => (proposing ? proposeChangeFormSchema(existing) : DirectCommitFormSchema),
    [proposing, existing],
  );
  const form = useForm<CommitFormValues>({
    // The schema follows the selected branch: RHF reads the resolver afresh on every render.
    resolver: zodResolver(schema),
    defaultValues: {
      path: DEFAULT_PATH,
      content: DEFAULT_CONTENT,
      message: '',
      newBranch: suggestBranchName(DEFAULT_PATH, branchNames),
    },
  });
  const path = useWatch({ control: form.control, name: 'path' });
  const branchEdited = form.formState.dirtyFields.newBranch === true;

  // Keep suggesting a branch named after the file until the person types their own name.
  useEffect(() => {
    if (!branchEdited) form.setValue('newBranch', suggestBranchName(path, branchNames));
  }, [path, branchNames, branchEdited, form]);

  // A file opened for editing replaces the path and content.
  useEffect(() => {
    if (!prefill) return;
    form.setValue('path', prefill.path, { shouldDirty: true, shouldValidate: false });
    form.setValue('content', prefill.content, { shouldDirty: true, shouldValidate: false });
  }, [prefill, form]);

  const refreshRepository = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['branches', repositoryId] }),
      qc.invalidateQueries({ queryKey: ['contents', repositoryId] }),
      qc.invalidateQueries({ queryKey: ['commits', repositoryId] }),
      qc.invalidateQueries({ queryKey: ['mr', repositoryId] }),
    ]);

  const directCommit = useMutation({
    mutationFn: async (values: CommitFormValues) => {
      // Staging and committing fail for different reasons; say which one did.
      try {
        await repoApi.putFile(repositoryId, values.path, values.content, branch);
      } catch (error: unknown) {
        throw new Error(`The file could not be staged: ${getErrorMessage(error)}`);
      }
      try {
        return await repoApi.commit(repositoryId, branch, commitMessageFor(values));
      } catch (error: unknown) {
        throw new Error(`The file is staged on ${branch}, but the commit failed: ${getErrorMessage(error)}`);
      }
    },
    onSettled: refreshRepository,
  });

  const propose = useMutation({
    mutationFn: (values: CommitFormValues) =>
      proposeChange(
        {
          createBranch: (input) => repoApi.createBranch(repositoryId, input),
          putFile: (filePath, content, ref) => repoApi.putFile(repositoryId, filePath, content, ref),
          commit: (ref, message) => repoApi.commit(repositoryId, ref, message),
          openMergeRequest: (input) => repoApi.openMR({ repositoryId, ...input }),
        },
        {
          targetBranch: branch,
          newBranch: values.newBranch.trim(),
          path: values.path,
          content: values.content,
          message: commitMessageFor(values),
        },
      ),
    onSuccess: async (outcome) => {
      await refreshRepository();
      if (outcome.kind === 'opened') {
        router.push(`/app/merge-requests/${outcome.mergeRequest.id}`);
      } else if (outcome.branch) {
        onSelectBranch(outcome.branch);
      }
    },
  });

  const onSubmit = form.handleSubmit(async (values) => {
    directCommit.reset();
    propose.reset();
    // Each mutation keeps its own outcome for the messages below; nothing else needs the rejection.
    if (proposing) await propose.mutateAsync(values);
    else await directCommit.mutateAsync(values).catch(() => undefined);
  });

  const outcome = propose.data;
  const pending = form.formState.isSubmitting || directCommit.isPending || propose.isPending;
  const errors = form.formState.errors;

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Stage and commit a file" className="space-y-4">
      <FieldGroup>
        <Field label="Path" htmlFor="repo-file-path" error={errors.path?.message} required>
          <Input id="repo-file-path" {...form.register('path')} />
        </Field>
        <Field label="Commit message" htmlFor="repo-commit-message" hint={`defaults to “Update ${path}”`} error={errors.message?.message}>
          <Input id="repo-commit-message" placeholder="Commit message…" {...form.register('message')} />
        </Field>
        <Field label="Content" htmlFor={COMMIT_CONTENT_FIELD_ID} className="sm:col-span-2" error={errors.content?.message}>
          <Textarea id={COMMIT_CONTENT_FIELD_ID} rows={4} className="font-mono text-xs" {...form.register('content')} />
        </Field>
        {proposing ? (
          <Field
            label="New branch"
            htmlFor="repo-new-branch"
            hint="letters, digits, . _ - /"
            className="sm:col-span-2"
            error={errors.newBranch?.message}
            required
          >
            <Input id="repo-new-branch" className="font-mono text-xs" {...form.register('newBranch')} />
          </Field>
        ) : null}
      </FieldGroup>

      {proposing ? (
        <p className="text-xs text-text-muted">
          Saving creates this branch from <span className="font-mono">{branch}</span>, commits the file there and opens a
          merge request into <span className="font-mono">{branch}</span> for review.
        </p>
      ) : null}

      <Button type="submit" disabled={pending}>
        {proposing ? (
          <>
            <GitPullRequest className="mr-1.5 h-3.5 w-3.5" />
            Commit to new branch and open merge request
          </>
        ) : (
          <>
            <Save className="mr-1.5 h-3.5 w-3.5" />
            Stage + commit
          </>
        )}
      </Button>

      {directCommit.isError ? (
        <p role="alert" className="text-xs text-destructive">
          {getErrorMessage(directCommit.error, 'The commit could not be created.')}
        </p>
      ) : null}
      {directCommit.isSuccess ? (
        <p role="status" className="text-xs text-success">
          Committed {directCommit.data.oid.slice(0, 12)} on {branch}.
        </p>
      ) : null}
      {outcome?.kind === 'failed' ? (
        <p role="alert" className="text-xs text-destructive">
          {proposeFailureMessage(outcome, branch, getErrorMessage(outcome.error, 'the request failed'))}
        </p>
      ) : null}
      {outcome?.kind === 'opened' ? (
        <p role="status" className="text-xs text-success">
          Opened merge request #{outcome.mergeRequest.number} from {outcome.branch}. Opening it…
        </p>
      ) : null}
    </form>
  );
}
