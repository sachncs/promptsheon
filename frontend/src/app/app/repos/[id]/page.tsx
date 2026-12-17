'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Pencil, Plus, History, ShieldCheck, Link2 } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { repoApi, type BranchItem } from '@/lib/api';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { HashChip } from '@/components/brand/hash-chip';
import { StatusPill } from '@/components/brand/status-pill';
import { Drawer, DrawerContent, DrawerTrigger } from '@/components/brand/drawer';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/brand/tabs';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';
import { COMMIT_CONTENT_FIELD_ID, CommitForm, type CommitFormPrefill } from '@/components/repos/commit-form';
import { NewBranchDialog } from '@/components/repos/new-branch-dialog';
import { branchProtection, protectionExplanation } from '@/lib/repo-workflow';
import { capabilityBindingApi } from '@/lib/capability-binding-api';
import { capabilityDrivenBy, drivesText, type RepositoryPathBinding } from '@/lib/capability-binding';

type Tab = 'tree' | 'branches' | 'merge-requests' | 'commits';

export default function RepositoryDetail() {
  const session = useRequireSession();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [tab, setTab] = useState<Tab>('tree');

  const repo = useQuery({
    queryKey: ['repo', id],
    queryFn: () => repoApi.get(id),
    enabled: Boolean(session && id),
  });

  // Null until the person picks a branch: the repository's default branch is selected until then.
  const [pickedRef, setPickedRef] = useState<string | null>(null);
  const ref = pickedRef ?? repo.data?.defaultBranch ?? '';
  const branches = useQuery({
    queryKey: ['branches', id],
    queryFn: () => repoApi.listBranches(id),
    enabled: Boolean(session && id),
  });
  const contents = useQuery({
    queryKey: ['contents', id, ref],
    queryFn: () => repoApi.listContents(id, ref),
    enabled: Boolean(session && id && ref),
  });
  const commits = useQuery({
    queryKey: ['commits', id, ref],
    queryFn: () => repoApi.listCommits(id, ref),
    enabled: Boolean(session && id && ref),
  });
  const mrs = useQuery({
    queryKey: ['mr', id],
    queryFn: () => repoApi.listMRs(id, 'open'),
    enabled: Boolean(session && id),
  });

  // Paths that drive a capability: merging a change to one makes that capability's next version.
  const bindings = useQuery({
    queryKey: ['repo-capability-bindings', id],
    queryFn: () => capabilityBindingApi.listForRepository(id),
    enabled: Boolean(session && id),
  });

  const [viewed, setViewed] = useState<{ path: string; blobOid: string } | null>(null);
  const viewedFile = useQuery({
    queryKey: ['contents', id, ref, 'file', viewed?.path],
    queryFn: () => repoApi.getFile(id, viewed?.path ?? '', ref),
    enabled: Boolean(session && id && ref && viewed),
  });
  // The file "Edit this file" loaded into the commit form; focus moves to its content once the file view closes.
  const [editing, setEditing] = useState<CommitFormPrefill | null>(null);
  const focusContentOnClose = useRef(false);
  const viewedContent = viewedFile.data?.data.content ?? null;

  const editViewedFile = () => {
    if (!viewed || viewedContent === null) return;
    setEditing({ path: viewed.path, content: viewedContent });
    focusContentOnClose.current = true;
    setViewed(null);
  };

  const branchNames = useMemo(() => {
    const names = (branches.data ?? []).map((b: BranchItem) => b.name);
    const defaultBranch = repo.data?.defaultBranch;
    return defaultBranch && !names.includes(defaultBranch) ? [defaultBranch, ...names] : names;
  }, [branches.data, repo.data?.defaultBranch]);

  if (!session) return null;

  if (repo.isError) {
    return <QueryError message={repo.error} onRetry={() => void repo.refetch()} />;
  }
  if (repo.isLoading) return <div className="text-text-muted text-sm">Loading…</div>;
  if (!repo.data) return (
    <div className="text-text-muted text-sm">Repository not found.</div>
  );

  const r = repo.data;
  const drivenBy = (path: string) => capabilityDrivenBy(bindings.data ?? [], ref, path);
  const viewedDrives = viewed ? drivenBy(viewed.path) : null;
  const protection = branchProtection(r, ref, branches.data ?? []);

  return (
    <div className="space-y-6">
      <div>
        <Link href="/app/repos" className="inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-text-default">
          <ArrowLeft className="h-3 w-3" />Repositories
        </Link>
        <PageHeader
          eyebrow="Repository"
          title={r.name}
          subtitle={`Branch strategy default: ${r.defaultBranch}. Visibility ${r.visibility}. Approvers ${r.minApprovers}+ .`}
          actions={<HashChip hash={r.id} length={32} />}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <ThemedSelect
          value={ref}
          onValueChange={setPickedRef}
          options={branchNames.map((name) => ({ value: name, label: name }))}
          ariaLabel="Branch"
          triggerClassName="h-8 text-xs w-44"
        />
        <span className="text-xs text-text-subtle">
          {String(branchNames.length)} branch(es)
        </span>
      </div>
      {protection.movesOnlyByMerge ? (
        <p
          data-testid="branch-protection"
          className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-text-default"
        >
          <ShieldCheck aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          <span>
            <span className="font-medium">{ref} is protected.</span> {protectionExplanation(protection, r)}
          </span>
        </p>
      ) : null}

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsList>
          <TabsTrigger value="tree">Tree</TabsTrigger>
          <TabsTrigger value="branches">Branches</TabsTrigger>
          <TabsTrigger value="commits">Commits</TabsTrigger>
          <TabsTrigger value="merge-requests">Merge requests</TabsTrigger>
        </TabsList>

        <TabsContent value="tree">
          <div className="space-y-5">
            <Surface>
              <SurfaceHeader title={`Tree at ${ref}`} description={`${(contents.data ?? []).length} entries staged on this ref`} />
              {bindings.isError ? <QueryError message={bindings.error} onRetry={() => void bindings.refetch()} /> : null}
              {contents.isError ? (
                <QueryError message={contents.error} onRetry={() => void contents.refetch()} />
              ) : (contents.data ?? []).length === 0 ? (
                <div className="text-text-muted text-sm">No staged files.</div>
              ) : (
                <DataTable
                  rows={contents.data ?? []}
                  rowKey={(r) => r.path}
                  onRowClick={(row) => setViewed({ path: row.path, blobOid: row.blobOid })}
                  columns={[
                    {
                      key: 'path',
                      header: 'Path',
                      render: (r) => <span className="font-mono text-xs text-text-default">{r.path}</span>,
                    },
                    {
                      key: 'oid',
                      header: 'Blob',
                      render: (r) => <HashChip hash={r.blobOid} length={16} />,
                    },
                    { key: 'size', header: 'Size', render: (r) => `${r.size} b` },
                    {
                      key: 'drives',
                      header: 'Capability',
                      render: (row) => {
                        const bound = drivenBy(row.path);
                        return bound ? <DrivesLink binding={bound} /> : <span className="text-xs text-text-subtle">—</span>;
                      },
                    },
                  ]}
                />
              )}
            </Surface>

            <Surface>
              <Drawer open={viewed !== null} onOpenChange={(o) => !o && setViewed(null)}>
                <DrawerTrigger asChild>
                  <span className="hidden" />
                </DrawerTrigger>
                <DrawerContent
                  title={viewed?.path ?? ''}
                  description={viewed ? `blob ${viewed.blobOid.slice(0, 16)}…` : undefined}
                  onCloseAutoFocus={(event) => {
                    if (!focusContentOnClose.current) return;
                    focusContentOnClose.current = false;
                    event.preventDefault();
                    const content = document.getElementById(COMMIT_CONTENT_FIELD_ID);
                    content?.focus();
                    content?.scrollIntoView({ block: 'center' });
                  }}
                >
                  {viewedDrives ? (
                    <p className="mb-3 text-xs text-text-muted" data-testid="file-drives-capability">
                      <DrivesLink binding={viewedDrives} />. Merging a change to this file into {ref} makes its next version.
                    </p>
                  ) : null}
                  {viewedFile.isError ? (
                    <QueryError message={viewedFile.error} onRetry={() => void viewedFile.refetch()} />
                  ) : (
                    <pre tabIndex={0} className="max-h-[60vh] overflow-auto rounded-md border border-border-subtle bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
                      {viewedFile.data ? (viewedFile.data.data.content ?? '(binary)') : 'loading…'}
                    </pre>
                  )}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                    <p className="text-xs text-text-muted">
                      {viewedFile.data && viewedContent === null
                        ? 'Read-only view. A binary file cannot be edited here.'
                        : `Read-only view. "Edit this file" loads it into the ${protection.movesOnlyByMerge ? 'Propose a change' : 'Stage a file'} form.`}
                    </p>
                    <Button size="sm" onClick={editViewedFile} disabled={viewedContent === null}>
                      <Pencil className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />Edit this file
                    </Button>
                  </div>
                </DrawerContent>
              </Drawer>
              <SurfaceHeader
                title={protection.movesOnlyByMerge ? 'Propose a change' : 'Stage a file'}
                description={
                  protection.movesOnlyByMerge
                    ? `${ref} accepts changes only through a merge request, so your file is committed to a new branch.`
                    : 'Files written here are pinned the next time you commit.'
                }
              />
              <CommitForm
                repositoryId={id}
                branch={ref}
                protection={protection}
                branchNames={branchNames}
                onSelectBranch={setPickedRef}
                prefill={editing}
              />
            </Surface>
          </div>
        </TabsContent>

        <TabsContent value="branches">
          <Surface padded={false}>
            <SurfaceHeader
              className="px-5 pt-5"
              title="Branches"
              description="Movable refs with optional protection."
              actions={
                <NewBranchDialog
                  repositoryId={id}
                  branchNames={branchNames}
                  defaultFrom={ref}
                  onCreated={(name) => {
                    setPickedRef(name);
                  }}
                />
              }
            />
            {branches.isError ? (
              <QueryError message={branches.error} onRetry={() => void branches.refetch()} />
            ) : <DataTable
              className="rounded-none border-0 border-t border-border-subtle"
              rows={branches.data ?? []}
              rowKey={(r) => r.id}
              columns={[
                { key: 'name', header: 'Name', render: (r) => <span className="font-mono text-xs">{r.name}</span> },
                {
                  key: 'head',
                  header: 'Head',
                  render: (r) => (r.headCommitOid
                    ? <HashChip hash={r.headCommitOid} length={16} />
                    : <span className="text-text-subtle text-xs">—</span>),
                },
                {
                  key: 'protected',
                  header: 'Protected',
                  render: (row) => (branchProtection(r, row.name, [row]).movesOnlyByMerge
                    ? <StatusPill kind="approved" label="Merge only" />
                    : <StatusPill kind="neutral" label="—" />),
                },
              ]}
            />}
          </Surface>
        </TabsContent>

        <TabsContent value="commits">
          <Surface padded={false}>
            <SurfaceHeader className="px-5 pt-5" title={`Commits on ${ref}`} />
            {commits.isError ? (
              <QueryError message={commits.error} onRetry={() => void commits.refetch()} />
            ) : (commits.data ?? []).length === 0 ? (
              <div className="px-5 pb-5 text-text-muted text-sm">No commits yet.</div>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {(commits.data ?? []).map((c) => (
                  <li key={c.oid} className="flex items-center gap-3 px-5 py-3">
                    <History className="h-4 w-4 text-text-muted" />
                    <HashChip hash={c.oid} length={16} />
                    <div className="flex-1 truncate text-sm text-text-default">{c.message}</div>
                    <span className="text-xs text-text-subtle">
                      {new Date(c.timestamp).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Surface>
        </TabsContent>

        <TabsContent value="merge-requests">
          <Surface padded={false}>
            <SurfaceHeader
              className="px-5 pt-5"
              title="Open merge requests"
              actions={
                <Link href={`/app/merge-requests`}>
                  <Button variant="outline" size="sm">
                    <Plus className="mr-1 h-3 w-3" />Open MR
                  </Button>
                </Link>
              }
            />
            {mrs.isError ? (
              <QueryError message={mrs.error} onRetry={() => void mrs.refetch()} />
            ) : (mrs.data ?? []).length === 0 ? (
              <div className="px-5 pb-5 text-text-muted text-sm">No open merge requests.</div>
            ) : (
              <DataTable
                className="rounded-none border-0 border-t border-border-subtle"
                rows={mrs.data ?? []}
                rowKey={(r) => r.id}
                onRowClick={(r) => { router.push(`/app/merge-requests/${r.id}`); }}
                columns={[
                  { key: 'n', header: '#', render: (r) => `#${r.number}` },
                  { key: 'title', header: 'Title', render: (r) => <span className="font-medium text-text-strong">{r.title}</span> },
                  {
                    key: 'branches',
                    header: 'Branches',
                    render: (r) => (
                      <span className="font-mono text-xs text-text-muted">
                        {r.sourceBranch} → {r.targetBranch}
                      </span>
                    ),
                  },
                  { key: 'state', header: 'State', render: (r) => <StatusPill kind={r.status === 'open' ? 'review' : 'active'} /> },
                ]}
              />
            )}
          </Surface>
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** "Drives capability <name>", linking to the capability a bound path makes versions of. */
function DrivesLink({ binding }: { binding: RepositoryPathBinding }) {
  return (
    <Link
      href={`/app/capabilities/${binding.capabilityId}`}
      onClick={(event) => event.stopPropagation()}
      className="inline-flex items-center gap-1 text-xs font-medium text-brand-highlight hover:underline"
    >
      <Link2 aria-hidden="true" className="h-3 w-3" />
      {drivesText(binding)}
    </Link>
  );
}
