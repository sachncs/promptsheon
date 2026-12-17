'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitMerge, Link2, Unlink } from 'lucide-react';
import { projectApi, repoApi, userApi } from '@/lib/api';
import { capabilityBindingApi } from '@/lib/capability-binding-api';
import {
  bindErrorMessage,
  bindFormSchema,
  bindingSummary,
  lastSyncText,
  type BindFormValues,
} from '@/lib/capability-binding';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Field } from '@/components/brand/field';
import { ThemedSelect } from '@/components/brand/themed-select';
import { HashChip } from '@/components/brand/hash-chip';
import { ConfirmDialog } from '@/components/brand/confirm-dialog';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';

/** Props of {@link RepoBindingPanel}. */
export interface RepoBindingPanelProps {
  capabilityId: string;
  /** The capability's project, whose workspace's repositories are offered for binding. */
  projectId: string;
}

/** Roles that may bind or unbind; the server's access matrix enforces the same rule. */
const BINDING_ROLES: ReadonlySet<string> = new Set(['approver', 'admin']);

/**
 * The capability's link to a repository file: "Bound to <repo>/<path> on <branch>" with the last
 * synced commit, and, for approvers and admins, the bind form or the unbind action.
 */
export function RepoBindingPanel({ capabilityId, projectId }: RepoBindingPanelProps) {
  const qc = useQueryClient();
  const binding = useQuery({
    queryKey: ['capability-binding', capabilityId],
    queryFn: () => capabilityBindingApi.get(capabilityId),
  });
  const me = useQuery({ queryKey: ['me'], queryFn: () => userApi.me().then((r) => r.data) });
  const canBind = BINDING_ROLES.has(me.data?.role ?? '');
  const [confirmUnbind, setConfirmUnbind] = useState(false);

  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: ['capability-binding', capabilityId] }),
    qc.invalidateQueries({ queryKey: ['versions', capabilityId] }),
  ]);
  const unbind = useMutation({
    mutationFn: () => capabilityBindingApi.unbind(capabilityId),
    onSuccess: async () => {
      setConfirmUnbind(false);
      await refresh();
    },
  });

  return (
    <Surface>
      <SurfaceHeader
        title="Repository"
        description="A bound capability takes its next version from every merge that changes its file."
      />
      {binding.isError ? (
        <QueryError message={binding.error} onRetry={() => void binding.refetch()} />
      ) : binding.isLoading ? (
        <p className="text-sm text-text-muted">Loading…</p>
      ) : binding.data ? (
        <div className="space-y-3" data-testid="capability-binding">
          <p className="flex items-start gap-2 text-sm text-text-default">
            <Link2 aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand-highlight" />
            <Link href={`/app/repos/${binding.data.repositoryId}`} className="font-medium text-brand-highlight hover:underline">
              {bindingSummary(binding.data)}
            </Link>
          </p>
          <p className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
            {binding.data.lastSyncedCommitOid ? <HashChip hash={binding.data.lastSyncedCommitOid} length={12} /> : null}
            <span>{lastSyncText(binding.data)}</span>
          </p>
          {canBind ? (
            <>
              <Button variant="outline" size="sm" onClick={() => setConfirmUnbind(true)}>
                <Unlink aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />Unbind
              </Button>
              <ConfirmDialog
                open={confirmUnbind}
                onOpenChange={setConfirmUnbind}
                title="Unbind this capability?"
                description={`Merges that change ${binding.data.path} will no longer make versions of this capability. Its existing versions keep their source commit.`}
                confirmLabel="Unbind"
                pending={unbind.isPending}
                onConfirm={() => unbind.mutate()}
              />
              {unbind.isError ? (
                <p role="alert" className="text-xs text-destructive">{bindErrorMessage(unbind.error, 'The capability could not be unbound.')}</p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : canBind ? (
        <BindForm capabilityId={capabilityId} projectId={projectId} onBound={refresh} />
      ) : (
        <p className="text-sm text-text-muted">Not bound to a repository. An approver or admin can bind it to a file.</p>
      )}
    </Surface>
  );
}

/** Picks a repository, branch and committed file, and binds the capability to it. */
function BindForm({ capabilityId, projectId, onBound }: { capabilityId: string; projectId: string; onBound: () => Promise<unknown> }) {
  const form = useForm<BindFormValues>({
    resolver: zodResolver(bindFormSchema),
    defaultValues: { repositoryId: '', branch: '', path: '' },
  });
  const [repositoryId, branch, path] = useWatch({ control: form.control, name: ['repositoryId', 'branch', 'path'] });

  const project = useQuery({ queryKey: ['project', projectId], queryFn: () => projectApi.get(projectId).then((r) => r.data) });
  const workspaceId = project.data?.workspaceId;
  const repos = useQuery({
    queryKey: ['repos', workspaceId],
    queryFn: () => repoApi.list(workspaceId ?? ''),
    enabled: Boolean(workspaceId),
  });
  const branches = useQuery({
    queryKey: ['branches', repositoryId],
    queryFn: () => repoApi.listBranches(repositoryId),
    enabled: repositoryId !== '',
  });
  const files = useQuery({
    queryKey: ['contents', repositoryId, branch],
    queryFn: () => repoApi.listContents(repositoryId, branch),
    enabled: repositoryId !== '' && branch !== '',
  });

  const bind = useMutation({
    mutationFn: (values: BindFormValues) => capabilityBindingApi.bind(capabilityId, values),
    onSuccess: onBound,
  });
  const onSubmit = form.handleSubmit(async (values) => {
    // The mutation keeps the error for the alert below.
    await bind.mutateAsync(values).catch(() => undefined);
  });

  if (project.isError) return <QueryError message={project.error} onRetry={() => void project.refetch()} />;
  if (repos.isError) return <QueryError message={repos.error} onRetry={() => void repos.refetch()} />;
  const repoOptions = (repos.data ?? []).map((repo) => ({ value: repo.id, label: repo.name }));

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3" aria-label="Bind to a repository file">
      <p className="text-sm text-text-muted">
        Not bound. Pick the file whose merges should make this capability&apos;s versions: a <span className="font-mono">.json</span> file
        holds the whole manifest; any other file holds the system prompt.
      </p>
      <Field label="Repository" htmlFor="bind-repository" error={form.formState.errors.repositoryId?.message}>
        <ThemedSelect
          id="bind-repository"
          value={repositoryId}
          onValueChange={(value) => {
            form.setValue('repositoryId', value, { shouldValidate: true });
            form.setValue('branch', repos.data?.find((repo) => repo.id === value)?.defaultBranch ?? '');
            form.setValue('path', '');
          }}
          options={repoOptions}
          placeholder={repoOptions.length === 0 ? 'No repositories in this workspace' : 'Pick a repository'}
          ariaLabel="Repository"
        />
      </Field>
      <Field label="Branch" htmlFor="bind-branch" error={form.formState.errors.branch?.message}>
        <ThemedSelect
          id="bind-branch"
          value={branch}
          onValueChange={(value) => {
            form.setValue('branch', value, { shouldValidate: true });
            form.setValue('path', '');
          }}
          options={(branches.data ?? []).map((item) => ({ value: item.name, label: item.name }))}
          placeholder="Pick a branch"
          disabled={repositoryId === ''}
          ariaLabel="Branch"
        />
      </Field>
      <Field label="File" htmlFor="bind-path" error={form.formState.errors.path?.message}>
        <ThemedSelect
          id="bind-path"
          value={path}
          onValueChange={(value) => form.setValue('path', value, { shouldValidate: true })}
          options={(files.data ?? []).map((file) => ({ value: file.path, label: file.path }))}
          placeholder={files.data && files.data.length === 0 ? 'No files on this branch' : 'Pick a file'}
          disabled={branch === ''}
          ariaLabel="File"
        />
      </Field>
      {bind.isError ? (
        <p role="alert" className="text-xs text-destructive">{bindErrorMessage(bind.error, 'The capability could not be bound.')}</p>
      ) : null}
      <Button type="submit" size="sm" disabled={bind.isPending || path === ''}>
        <GitMerge aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />Bind to this file
      </Button>
    </form>
  );
}
