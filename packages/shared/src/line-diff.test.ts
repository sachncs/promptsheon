import { describe, expect, it } from 'vitest';
import { countChanges, diffLines, splitLines } from './line-diff.js';

/** Renders hunks as `diff -u` body lines, so expectations read like a patch. */
function render(oldText: string, newText: string, context?: number): string[] {
  const hunks = diffLines(oldText, newText, context === undefined ? {} : { context });
  if (!hunks) throw new Error('diff too large');
  return hunks.flatMap((hunk) => [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines.map((line) => `${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}${line.text}`),
  ]);
}

describe('diffLines', () => {
  it('finds no hunks for equal text, whatever its line endings or final newline', () => {
    expect(diffLines('a\nb\n', 'a\nb\n')).toEqual([]);
    expect(diffLines('a\r\nb\r\n', 'a\nb')).toEqual([]);
  });

  it('writes a one-line change as a removal then an addition with context', () => {
    expect(render('Answer with the city.\nBe brief.\n', 'Answer with the capital only.\nBe brief.\n')).toEqual([
      '@@ -1,2 +1,2 @@',
      '-Answer with the city.',
      '+Answer with the capital only.',
      ' Be brief.',
    ]);
  });

  it('numbers lines on both sides', () => {
    const [hunk] = diffLines('a\nb\nc\n', 'a\nB\nc\n') ?? [];
    expect(hunk?.lines).toEqual([
      { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'remove', text: 'b', oldLine: 2, newLine: null },
      { kind: 'add', text: 'B', oldLine: null, newLine: 2 },
      { kind: 'context', text: 'c', oldLine: 3, newLine: 3 },
    ]);
  });

  it('diffs a new file and a deleted file against nothing', () => {
    expect(render('', 'one\ntwo\n')).toEqual(['@@ -0,0 +1,2 @@', '+one', '+two']);
    expect(render('one\n', '')).toEqual(['@@ -1,1 +0,0 @@', '-one']);
  });

  it('splits distant changes into separate hunks and joins close ones', () => {
    const old = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const changed = old.replace('line 2\n', 'LINE 2\n').replace('line 18\n', 'LINE 18\n');
    expect(diffLines(old, changed)?.map((hunk) => [hunk.oldStart, hunk.oldLines])).toEqual([[1, 5], [15, 6]]);
    const close = old.replace('line 2\n', 'LINE 2\n').replace('line 8\n', 'LINE 8\n');
    expect(diffLines(old, close)).toHaveLength(1);
  });

  it('finds the shortest edit, keeping moved-around common lines as context', () => {
    expect(render('a\nb\nc\na\nb\nb\na\n', 'c\nb\na\nb\na\nc\n', 10).filter((line) => !line.startsWith(' ')).length - 1).toBe(5);
  });

  it('refuses a change needing more edits than allowed rather than searching on', () => {
    const old = Array.from({ length: 50 }, (_, i) => `old ${i}`).join('\n');
    const next = Array.from({ length: 50 }, (_, i) => `new ${i}`).join('\n');
    expect(diffLines(old, next, { maxEdits: 20 })).toBeNull();
    expect(diffLines(old, next, { maxEdits: 100 })).not.toBeNull();
  });

  it('counts additions and deletions', () => {
    expect(countChanges(diffLines('a\nb\n', 'a\nc\nd\n') ?? [])).toEqual({ additions: 2, deletions: 1 });
  });
});

describe('splitLines', () => {
  it('ends the last line at a final break instead of adding an empty one', () => {
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a\n')).toEqual(['a']);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
  });
});
