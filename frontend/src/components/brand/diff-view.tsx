import type { DiffHunk, DiffLine } from '@promptsheon/shared/line-diff';
import { cn } from '@/lib/utils';

const CHANGE: Record<DiffLine['kind'], { mark: string; label: string; row: string }> = {
  add: { mark: '+', label: 'Added', row: 'bg-success/10 text-text-strong' },
  remove: { mark: '−', label: 'Removed', row: 'bg-destructive/10 text-text-strong' },
  context: { mark: ' ', label: 'Unchanged', row: 'text-text-muted' },
};

/**
 * Unified diff hunks as a table: old and new line numbers, the kind of change and the line. Each
 * change is named in words for screen readers ("Added", "Removed") as well as marked + and −, and
 * each hunk starts with its `@@ -old +new @@` range. The table scrolls sideways rather than
 * wrapping, so long lines keep their indentation.
 */
export function DiffView({ hunks, caption, className }: { hunks: readonly DiffHunk[]; caption: string; className?: string }) {
  return (
    <div className={cn('overflow-x-auto rounded-md border border-border-subtle bg-surface-0', className)} tabIndex={0} role="region" aria-label={caption}>
      <table className="w-full border-collapse font-mono text-xs leading-relaxed">
        <caption className="sr-only">{caption}</caption>
        <thead className="sr-only">
          <tr>
            <th scope="col">Old line</th>
            <th scope="col">New line</th>
            <th scope="col">Change</th>
            <th scope="col">Content</th>
          </tr>
        </thead>
        {hunks.map((hunk) => (
          <tbody key={`${hunk.oldStart}:${hunk.newStart}`}>
            <tr className="bg-surface-2/60 text-text-subtle">
              <td colSpan={4} className="px-3 py-1">
                @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
              </td>
            </tr>
            {hunk.lines.map((line) => {
              const change = CHANGE[line.kind];
              return (
                <tr key={`${line.oldLine ?? '-'}:${line.newLine ?? '-'}`} className={change.row}>
                  <td className="w-10 select-none px-2 text-right text-text-subtle">{line.oldLine ?? ''}</td>
                  <td className="w-10 select-none px-2 text-right text-text-subtle">{line.newLine ?? ''}</td>
                  <td className="w-5 select-none px-1 text-center">
                    <span aria-hidden="true">{change.mark}</span>
                    <span className="sr-only">{change.label}</span>
                  </td>
                  <td className="whitespace-pre px-2">{line.text}</td>
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}
