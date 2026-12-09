/** Normalises a repository path and rejects traversal, so a stored path cannot escape its root. */
export function normalizePath(input: string): string {
  let p = input.replace(/^\/+/, '').replace(/\/+$/, '');
  if (p === '' || p === '.') return '';
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) throw new Error(`path escapes the repository: ${input}`);
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join('/');
}
