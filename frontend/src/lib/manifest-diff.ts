import { diffLines, type DiffHunk } from '@promptsheon/shared/line-diff';

/**
 * How an approver reads what a release changes: its manifest against the
 * manifest of the release it would replace, as line hunks. Both are printed
 * the same way first (keys sorted, two-space indent), so a diff shows changed
 * values, never a change in key order or spacing.
 */

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, entry]) => [key, sortedKeys(entry)]));
  }
  return value;
}

/** A stored manifest as reviewers read it: sorted, indented JSON, or the text as stored when it is not JSON. */
export function manifestText(manifest: string): string {
  try {
    return `${JSON.stringify(sortedKeys(JSON.parse(manifest)), null, 2)}\n`;
  } catch {
    return manifest;
  }
}

/**
 * The hunks that turn `previous` (the active release's manifest, or null when there is none, so
 * every line is new) into `candidate`. Null when the change is too large to diff in the browser.
 */
export function manifestDiff(previous: string | null, candidate: string): DiffHunk[] | null {
  return diffLines(previous === null ? '' : manifestText(previous), manifestText(candidate));
}
