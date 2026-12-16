'use client';

import { useQuery } from '@tanstack/react-query';
import type { MergeRequestFileDiff } from '@promptsheon/shared/validation';
import { repoApi } from '@/lib/api';
import { DiffView } from '@/components/brand/diff-view';
import { QueryError } from '@/components/brand/query-error';
import { Surface, SurfaceHeader } from '@/components/brand/surface';

const STATUS_LABEL: Record<MergeRequestFileDiff['status'], string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
};

/** The anchor of one file's diff, so the file list can link to it. */
function fileAnchor(index: number): string {
  return `mr-file-${index}`;
}

function changeSummary(file: MergeRequestFileDiff): string {
  switch (file.content.kind) {
    case 'text':
      return `+${file.content.additions} −${file.content.deletions}`;
    case 'binary':
      return 'binary';
    case 'too_large':
      return 'too large to show';
  }
}

function FileBody({ file }: { file: MergeRequestFileDiff }) {
  switch (file.content.kind) {
    case 'binary':
      return <p className="text-sm text-text-muted">Binary file ({file.oldSize} → {file.newSize} bytes); its content is not shown.</p>;
    case 'too_large':
      return <p className="text-sm text-text-muted">This file is too large to diff here ({file.oldSize} → {file.newSize} bytes).</p>;
    case 'text':
      return file.content.hunks.length === 0
        ? <p className="text-sm text-text-muted">No line changed; only line endings or the final newline differ.</p>
        : <DiffView hunks={file.content.hunks} caption={`Changes to ${file.path}`} />;
  }
}

/**
 * What a merge request changes: the list of files its reviewed source commit adds, modifies or
 * deletes against the target it merges onto, then each file's unified diff. Reviewers see exactly
 * the change their approval covers, since votes bind to that source commit.
 */
export function MergeRequestDiff({ mergeRequestId, targetBranch }: { mergeRequestId: string; targetBranch: string }) {
  const diff = useQuery({
    queryKey: ['mr-diff', mergeRequestId],
    queryFn: () => repoApi.getMRDiff(mergeRequestId),
    enabled: Boolean(mergeRequestId),
    retry: false,
  });

  if (diff.isError) {
    return (
      <Surface>
        <SurfaceHeader title="Changes" />
        <QueryError message={diff.error} onRetry={() => void diff.refetch()} />
      </Surface>
    );
  }
  if (!diff.data) {
    return (
      <Surface>
        <SurfaceHeader title="Changes" />
        <p className="text-sm text-text-muted">Loading the changes…</p>
      </Surface>
    );
  }

  const { files, truncated } = diff.data;
  return (
    <Surface>
      <SurfaceHeader
        title="Changes"
        description={`${files.length}${truncated ? '+' : ''} file${files.length === 1 ? '' : 's'} changed against ${targetBranch}${diff.data.base.commitOid ? ` (${diff.data.base.commitOid.slice(0, 12)})` : ''}.`}
      />
      {files.length === 0 ? (
        <p className="text-sm text-text-muted">The source commit has the same files as {targetBranch}.</p>
      ) : (
        <div className="space-y-5">
          <nav aria-label="Changed files">
            <ul className="space-y-1 text-sm">
              {files.map((file, index) => (
                <li key={file.path} className="flex items-center justify-between gap-3">
                  <a href={`#${fileAnchor(index)}`} className="truncate font-mono text-xs text-brand underline-offset-2 hover:underline">
                    {file.path}
                  </a>
                  <span className="shrink-0 text-xs text-text-muted">{STATUS_LABEL[file.status]} · {changeSummary(file)}</span>
                </li>
              ))}
            </ul>
            {truncated ? <p className="mt-2 text-xs text-text-muted">More files changed than are listed here.</p> : null}
          </nav>
          {files.map((file, index) => (
            <section key={file.path} id={fileAnchor(index)} aria-labelledby={`${fileAnchor(index)}-title`} className="space-y-2 scroll-mt-20">
              <h3 id={`${fileAnchor(index)}-title`} className="flex flex-wrap items-baseline gap-2 text-sm">
                <span className="font-mono text-text-strong">{file.path}</span>
                <span className="text-xs text-text-muted">{STATUS_LABEL[file.status]} · {changeSummary(file)}</span>
              </h3>
              <FileBody file={file} />
            </section>
          ))}
        </div>
      )}
    </Surface>
  );
}
