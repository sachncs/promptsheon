/**
 * Line diffs shown to reviewers: merge requests (the server diffs a commit's
 * files against its target) and release approvals (the console diffs a
 * candidate manifest against the active one). One implementation serves both,
 * so a reviewer reads the same notation everywhere.
 */

/** One line of a hunk: unchanged, added in the new text or removed from the old. */
export interface DiffLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
  /** 1-based line number in the old text; null for an added line. */
  oldLine: number | null;
  /** 1-based line number in the new text; null for a removed line. */
  newLine: number | null;
}

/** A run of changes with the unchanged lines around it, as in a unified diff. */
export interface DiffHunk {
  /** First old line the hunk covers (1-based), or 0 when it covers none. */
  oldStart: number;
  oldLines: number;
  /** First new line the hunk covers (1-based), or 0 when it covers none. */
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

/** Unchanged lines kept around each change, as `diff -u` does. */
export const DIFF_CONTEXT_LINES = 3;

/**
 * Most line edits (insertions plus deletions) a diff will search for. Myers'
 * search costs O((N+M)·D) time and O(D²) memory, so the bound keeps one
 * request's work predictable; a change larger than this is reported as too
 * large rather than computed.
 */
export const MAX_DIFF_EDITS = 2000;

/** Options of {@link diffLines}. */
export interface DiffOptions {
  /** Unchanged lines kept around each change; {@link DIFF_CONTEXT_LINES} by default. */
  context?: number;
  /** Most edits searched for; {@link MAX_DIFF_EDITS} by default. */
  maxEdits?: number;
}

/**
 * Splits text into lines. A final line break ends the last line rather than
 * starting an empty one, and `\r\n` counts as one break, so a file's lines do
 * not change with its line endings or final newline.
 */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Edit = { kind: DiffLine['kind']; oldIndex: number; newIndex: number };

/**
 * The shortest edit script from `a` to `b` (Myers, 1986), or null when it needs
 * more than `maxEdits` edits.
 */
function shortestEdit(a: readonly string[], b: readonly string[], maxEdits: number): Edit[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds the furthest x of diagonals -d-1..d+1 before round d, all backtracking reads.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));
      let x = down ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;
  const edits: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d] as Int32Array;
    const at = (diagonal: number): number => prev[diagonal + d + 1] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      edits.push({ kind: 'context', oldIndex: x, newIndex: y });
    }
    if (down) {
      y--;
      edits.push({ kind: 'add', oldIndex: x, newIndex: y });
    } else {
      x--;
      edits.push({ kind: 'remove', oldIndex: x, newIndex: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    edits.push({ kind: 'context', oldIndex: x, newIndex: y });
  }
  return edits.reverse();
}

/**
 * The unified-diff hunks that turn `oldText` into `newText`, line by line.
 * Returns an empty array when the lines are equal (see {@link splitLines}),
 * and null when the change needs more than `maxEdits` line edits.
 * Deterministic: equal inputs always give equal hunks.
 */
export function diffLines(oldText: string, newText: string, options: DiffOptions = {}): DiffHunk[] | null {
  const context = options.context ?? DIFF_CONTEXT_LINES;
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const edits = shortestEdit(a, b, options.maxEdits ?? MAX_DIFF_EDITS);
  if (!edits) return null;
  const lines: DiffLine[] = edits.map((edit) => ({
    kind: edit.kind,
    text: edit.kind === 'add' ? (b[edit.newIndex] ?? '') : (a[edit.oldIndex] ?? ''),
    oldLine: edit.kind === 'add' ? null : edit.oldIndex + 1,
    newLine: edit.kind === 'remove' ? null : edit.newIndex + 1,
  }));
  const changed = lines.flatMap((line, index) => (line.kind === 'context' ? [] : [index]));
  const hunks: DiffHunk[] = [];
  let i = 0;
  while (i < changed.length) {
    const first = changed[i] as number;
    let last = first;
    // Changes whose context would touch or overlap share one hunk.
    while (i + 1 < changed.length && (changed[i + 1] as number) - last <= 2 * context + 1) {
      i++;
      last = changed[i] as number;
    }
    i++;
    const slice = lines.slice(Math.max(0, first - context), Math.min(lines.length, last + context + 1));
    hunks.push(hunkOf(slice, lines, Math.max(0, first - context)));
  }
  return hunks;
}

function hunkOf(slice: DiffLine[], all: DiffLine[], start: number): DiffHunk {
  const oldLines = slice.filter((line) => line.kind !== 'add').length;
  const newLines = slice.filter((line) => line.kind !== 'remove').length;
  // A hunk that covers no old (or new) line starts after the line before it, as `diff -u` writes it.
  const before = all.slice(0, start);
  const oldBefore = before.filter((line) => line.kind !== 'add').length;
  const newBefore = before.filter((line) => line.kind !== 'remove').length;
  return {
    oldStart: oldLines === 0 ? oldBefore : oldBefore + 1,
    oldLines,
    newStart: newLines === 0 ? newBefore : newBefore + 1,
    newLines,
    lines: slice,
  };
}

/** Lines added and removed across `hunks`. */
export function countChanges(hunks: readonly DiffHunk[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') additions++;
      else if (line.kind === 'remove') deletions++;
    }
  }
  return { additions, deletions };
}
