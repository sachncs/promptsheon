// Proves that the local oxlint plugin rules fire through the real oxlint CLI
// and the frontend's real `.oxlintrc.json`. Run with `pnpm test:lint`.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const frontendDir = dirname(dirname(fileURLToPath(import.meta.url)));
const oxlintBin = join(frontendDir, 'node_modules', '.bin', 'oxlint');
const configPath = join(frontendDir, '.oxlintrc.json');
const RULE = 'promptsheon(no-double-assertion)';

/**
 * Lints one source snippet in a scratch directory with the frontend config.
 * Returns the oxlint exit code and the rule codes it reported.
 */
async function lint(dir, fileName, source) {
  const file = join(dir, fileName);
  await writeFile(file, source);
  try {
    const { stdout } = await run(oxlintBin, ['-c', configPath, '--format', 'json', file]);
    return { exitCode: 0, codes: parseCodes(stdout) };
  } catch (err) {
    if (typeof err.code !== 'number') throw err;
    return { exitCode: err.code, codes: parseCodes(err.stdout) };
  }
}

function parseCodes(stdout) {
  return JSON.parse(stdout).diagnostics.map((diagnostic) => diagnostic.code);
}

describe('promptsheon/no-double-assertion', () => {
  let dir = '';
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'promptsheon-oxlint-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const violations = [
    ['as-chain.ts', 'export const v = (1 as unknown as string);\n'],
    ['parenthesized.ts', 'export const v = ((1 as unknown) as string);\n'],
    ['angle-bracket.ts', 'export const v = <string><unknown>1;\n'],
    ['component.tsx', 'export const v = { a: 1 } as unknown as Map<string, number>;\n'],
  ];
  for (const [fileName, source] of violations) {
    it(`reports ${fileName}`, async () => {
      const result = await lint(dir, fileName, source);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.codes, [RULE]);
    });
  }

  const allowed = [
    ['single-assertion.ts', 'export const v = 1 as number;\n'],
    ['unknown-only.ts', 'export const v = 1 as unknown;\n'],
    ['other-double.ts', 'export const v = (1 as number) as 1;\n'],
  ];
  for (const [fileName, source] of allowed) {
    it(`allows ${fileName}`, async () => {
      const result = await lint(dir, fileName, source);
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.codes, []);
    });
  }
});
