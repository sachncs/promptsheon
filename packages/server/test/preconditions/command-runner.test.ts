import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PRECONDITION_PATH, runCommand } from '../../src/preconditions/command-runner.js';

/** Whether a process is still alive; signal 0 only checks. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The process a precondition runs in, exercised on real programs: no shell,
 * an environment built from nothing, a throwaway working directory, no stdin,
 * and a timeout and output cap that kill the whole process group.
 */
describe('runCommand', () => {
  const SECRET_VARIABLES = ['PROMPTSHEON_TEST_PRECONDITION_SECRET', 'ANTHROPIC_API_KEY', 'PROMPTSHEON_VAULT_MASTER_KEY', 'PROMPTSHEON_DB_PATH'];
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of SECRET_VARIABLES) {
      saved.set(name, process.env[name]);
      process.env[name] = `secret-value-of-${name}`;
    }
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('passes a program that exits 0 and fails one that does not, with its exit code', async () => {
    expect(await runCommand(['/usr/bin/true'], { timeoutMs: 5_000 })).toMatchObject({ outcome: 'passed', exitCode: 0, detail: '' });
    expect(await runCommand(['/bin/sh', '-c', 'exit 3'], { timeoutMs: 5_000 })).toMatchObject({ outcome: 'failed', exitCode: 3, detail: 'exited with code 3' });
  });

  it('hands shell syntax to the program literally: nothing is run, expanded or substituted', async () => {
    const payloads = ['; rm -rf /', '$(touch /tmp/promptsheon-precondition-pwned)', '`id`', '$HOME', '*', 'a && b', '| cat'];

    const result = await runCommand(['/bin/echo', ...payloads], { timeoutMs: 5_000 });

    expect(result).toMatchObject({ outcome: 'passed', outputExcerpt: `${payloads.join(' ')}\n` });
    expect(existsSync('/tmp/promptsheon-precondition-pwned')).toBe(false);
  });

  it('gives the program an environment built from nothing, so it cannot see the server\'s secrets', async () => {
    const result = await runCommand(['/usr/bin/env'], { timeoutMs: 5_000 });

    expect(result.outcome).toBe('passed');
    const variables = result.outputExcerpt.trim().split('\n').map((line) => line.slice(0, line.indexOf('=')));
    expect(variables.sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR']);
    expect(result.outputExcerpt).toContain(`PATH=${PRECONDITION_PATH}\n`);
    expect(result.outputExcerpt).not.toContain('secret-value-of-');
  });

  it('runs in a fresh, empty working directory that is removed afterwards', async () => {
    const result = await runCommand(['/bin/sh', '-c', 'pwd; ls -A | wc -l'], { timeoutMs: 5_000 });

    const [directory, entries] = result.outputExcerpt.trim().split('\n');
    expect(directory).toMatch(/promptsheon-precondition-/);
    expect(entries?.trim()).toBe('0');
    expect(existsSync(directory!)).toBe(false);
  });

  it('gives the program no stdin', async () => {
    // cat would wait forever on an open stdin; with none it reads end-of-file at once.
    expect(await runCommand(['/bin/cat'], { timeoutMs: 5_000 })).toMatchObject({ outcome: 'passed', outputExcerpt: '' });
  });

  it('kills a program that runs past its timeout, and the children it started', async () => {
    const started = Date.now();

    const result = await runCommand(['/bin/sh', '-c', '/bin/sleep 30 & echo $!; wait'], { timeoutMs: 300 });

    expect(result).toMatchObject({ outcome: 'timed_out', exitCode: null, detail: expect.stringContaining('300 ms') });
    expect(Date.now() - started).toBeLessThan(5_000);
    const grandchild = Number(result.outputExcerpt.trim());
    expect(grandchild).toBeGreaterThan(0);
    // The kill reaches the whole group; give the kernel a moment to reap it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(alive(grandchild)).toBe(false);
  });

  it('kills a program that writes more than its output cap', async () => {
    const result = await runCommand(['/usr/bin/yes'], { timeoutMs: 10_000, maxOutputBytes: 4_096 });

    expect(result).toMatchObject({ outcome: 'output_exceeded', exitCode: null, detail: expect.stringContaining('4096 bytes') });
    expect(result.outputExcerpt.length).toBeLessThanOrEqual(4_096);
  });

  it('reports a program that cannot start, without throwing', async () => {
    expect(await runCommand(['/no/such/program'], { timeoutMs: 5_000 })).toMatchObject({ outcome: 'error', exitCode: null, detail: expect.stringContaining('ENOENT') });
  });
});
