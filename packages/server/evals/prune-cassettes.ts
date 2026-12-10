/**
 * Lists, and with `--delete` removes, recorded Claude cassettes that no test
 * replayed. Run the full server and browser suites with
 * `PROMPTSHEON_CLAUDE_USAGE_LOG=<file>` set, then
 * `node --import tsx evals/prune-cassettes.ts <file> [--delete]`.
 * Re-recording after a prompt change leaves the old exchanges behind; they
 * are dead weight, and reviewers cannot tell them from live fixtures.
 */
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

/** Every cassette library in the repository. */
const LIBRARIES = [
  join(REPO_ROOT, 'packages', 'server', 'test', 'claude-cassettes'),
  join(REPO_ROOT, 'frontend', 'tests', 'e2e', 'claude-cassettes'),
];

function cassettesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => resolve(entry.parentPath, entry.name));
}

const [usageLog, flag] = process.argv.slice(2);
if (!usageLog) throw new Error('usage: prune-cassettes.ts <usage-log> [--delete]');
const used = new Set(readFileSync(usageLog, 'utf8').split('\n').filter(Boolean).map((path) => resolve(path)));
const unused = LIBRARIES.flatMap(cassettesUnder).filter((path) => !used.has(path));
for (const path of unused) {
  process.stdout.write(`${path}\n`);
  if (flag === '--delete') rmSync(path);
}
process.stdout.write(`${unused.length} unused cassette(s)${flag === '--delete' ? ' deleted' : ''}\n`);
