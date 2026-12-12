import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { codeOf, sourceFiles } from './helpers/source-scan.js';

/**
 * The executor builds a private spend gate from `costCap` when it is given no
 * `spendGate`. That fallback gate has no `onAdmitted` hook, so a request whose
 * run paid for a model call could not tell it had spent; it also would not
 * see other paths' in-flight holds. It exists for tests only: every production
 * executor must be handed the process-wide gate, which carries the hook.
 */

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** The argument text of every `new <name>(…)` call in `code`, parentheses balanced. */
function constructorArguments(code: string, name: string): string[] {
  const found: string[] = [];
  const opener = new RegExp(`new ${name}\\(`, 'g');
  for (let match = opener.exec(code); match; match = opener.exec(code)) {
    let depth = 1;
    let end = opener.lastIndex;
    while (depth > 0 && end < code.length) {
      const char = code[end];
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      end += 1;
    }
    found.push(code.slice(opener.lastIndex, end - 1));
  }
  return found;
}

function sitesOf(name: string): Array<{ file: string; args: string }> {
  return sourceFiles(SRC).flatMap((path) => constructorArguments(codeOf(path), name).map((args) => ({ file: relative(SRC, path), args })));
}

describe('production executors and the spend gate', () => {
  it('hands every production executor the shared gate, never a cost cap to build its own', () => {
    const sites = sitesOf('ManifestGraphExecutor');

    // The run executor and the red-team executor; a new site must be wired the same way.
    expect(sites.map((site) => site.file)).toEqual(['index.ts', 'index.ts']);
    for (const site of sites) {
      expect(site.args, site.file).toMatch(/\bspendGate\b/);
      expect(site.args, site.file).not.toMatch(/\bcostCap\b/);
    }
  });

  it('builds the shared gate once, with the admission hook', () => {
    const gates = sitesOf('SpendGate').filter((site) => site.file !== join('agents', 'executor', 'executor.ts'));

    expect(gates.map((site) => site.file)).toEqual(['index.ts']);
    expect(gates[0]?.args).toMatch(/\bonAdmitted\s*:/);
  });
});
