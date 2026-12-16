import { countChanges, diffLines, type MergeRequestFileDiff } from '@promptsheon/shared';
import type { TreeEntries } from '../repos/repo-store.js';

/** Bounds on one merge request diff, so a request's cost does not grow with the repository. */
export interface TreeDiffLimits {
  /** Most changed files listed; the rest are dropped and the diff is marked truncated. */
  maxFiles: number;
  /** Largest file, on either side, whose lines are diffed; a larger one is reported `too_large`. */
  maxFileBytes: number;
  /** Most bytes read across all files; files past it are reported `too_large`. */
  maxTotalBytes: number;
}

/** The limits the merge request diff route serves with. */
export const MERGE_REQUEST_DIFF_LIMITS: TreeDiffLimits = {
  maxFiles: 300,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
};

/** Reads a blob's size and, when at most `maxBytes` long, its bytes; null when it is missing. */
export type BlobReader = (oid: string, maxBytes: number) => { size: number; content: Buffer | null } | null;

/** Bytes inspected for a NUL when telling binary content from text, as Git does. */
const BINARY_SNIFF_BYTES = 8000;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The text of `content`, or null when it is binary: it has a NUL byte or is not valid UTF-8. */
function textOf(content: Buffer): string | null {
  if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
  try {
    return utf8.decode(content);
  } catch {
    return null;
  }
}

/** The side of a diff a file is absent from. */
const EMPTY_BLOB = { size: 0, content: Buffer.alloc(0) };

/**
 * The blob a tree names. Tree entries reference their blob (a foreign key), so a missing one is a
 * corrupt store, reported rather than shown as an empty or oversized file.
 */
function requireBlob(readBlob: BlobReader, oid: string, maxBytes: number): { size: number; content: Buffer | null } {
  const blob = readBlob(oid, maxBytes);
  if (!blob) throw new Error(`repository blob ${oid} is named by a tree but missing from the store`);
  return blob;
}

/**
 * The files that differ between `base` and `head` (path to blob oid), sorted by path, each with its
 * line hunks, or marked `binary` or `too_large` when its lines are not diffed. Files whose blob is
 * the same on both sides are left out. Deterministic for equal inputs and limits.
 */
export function diffTrees(
  base: TreeEntries,
  head: TreeEntries,
  readBlob: BlobReader,
  limits: TreeDiffLimits = MERGE_REQUEST_DIFF_LIMITS,
): { files: MergeRequestFileDiff[]; truncated: boolean } {
  const paths = [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((path) => base[path] !== head[path])
    .sort();
  let budget = limits.maxTotalBytes;
  const files = paths.slice(0, limits.maxFiles).map((path): MergeRequestFileDiff => {
    const oldBlobOid = base[path] ?? null;
    const newBlobOid = head[path] ?? null;
    const status = oldBlobOid === null ? 'added' : newBlobOid === null ? 'deleted' : 'modified';
    const fileLimit = Math.min(limits.maxFileBytes, Math.max(0, budget));
    const oldBlob = oldBlobOid === null ? EMPTY_BLOB : requireBlob(readBlob, oldBlobOid, fileLimit);
    const newBlob = newBlobOid === null ? EMPTY_BLOB : requireBlob(readBlob, newBlobOid, fileLimit);
    const sizes = { oldSize: oldBlob.size, newSize: newBlob.size };
    const entry = { path, status, oldBlobOid, newBlobOid, ...sizes } as const;
    if (!oldBlob.content || !newBlob.content || sizes.oldSize + sizes.newSize > budget) {
      return { ...entry, content: { kind: 'too_large' } };
    }
    budget -= sizes.oldSize + sizes.newSize;
    const oldText = textOf(oldBlob.content);
    const newText = textOf(newBlob.content);
    if (oldText === null || newText === null) return { ...entry, content: { kind: 'binary' } };
    const hunks = diffLines(oldText, newText);
    if (!hunks) return { ...entry, content: { kind: 'too_large' } };
    return { ...entry, content: { kind: 'text', hunks, ...countChanges(hunks) } };
  });
  return { files, truncated: paths.length > files.length };
}
