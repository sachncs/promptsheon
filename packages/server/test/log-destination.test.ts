import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const CHILD = fileURLToPath(new URL('./fixtures/log-destination-child.ts', import.meta.url));
const EXIT_WITHIN_MS = 10_000;

/** Runs the child and reports how it ended, killing it if it has not exited in time. */
async function run(mode: 'resilient' | 'default', file: string): Promise<{ code: number | null; hung: boolean; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD, mode, file], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const timer = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), EXIT_WITHIN_MS));
  const outcome = await Promise.race([exited, timer]);
  if (outcome === 'timeout') {
    child.kill('SIGKILL');
    await exited;
    return { code: null, hung: true, stderr };
  }
  return { code: outcome, hung: false, stderr };
}

describe('resilientLogDestination', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('neither crashes nor hangs the process when every write is refused, as on a full disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'promptsheon-log-'));
    dirs.push(dir);
    const file = join(dir, 'refusing.log');
    writeFileSync(file, '');

    const resilient = await run('resilient', file);
    expect(resilient).toMatchObject({ code: 0, hung: false });
    expect(resilient.stderr).toContain('logged');

    // pino's default destination throws the write error out of the event loop, then hangs on exit retrying it.
    const fallback = await run('default', file);
    expect(fallback.code === 0 && !fallback.hung).toBe(false);
  }, 30_000);
});
