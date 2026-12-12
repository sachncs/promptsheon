import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { handleShutdownSignals, SHUTDOWN_SIGNALS, type ShutdownSignal } from '../src/infrastructure/shutdown-signals.js';

const CHILD = fileURLToPath(new URL('./fixtures/shutdown-signals-child.ts', import.meta.url));

/** Runs the child, sends SIGTERM once it is ready, and returns its output and exit code. */
async function terminate(mode: 'handled' | 'unhandled'): Promise<{ output: string; code: number | null }> {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('ready')) resolve();
    });
    child.once('exit', () => reject(new Error(`child exited before it was ready: ${output}`)));
  });
  child.kill('SIGTERM');
  const code = await exited;
  return { output, code };
}

describe('handleShutdownSignals', () => {
  it('replaces every handler a dependency installed with the given one', () => {
    const listeners = new Map<ShutdownSignal, Array<() => void>>(SHUTDOWN_SIGNALS.map((signal) => [signal, [() => undefined]]));
    const received: ShutdownSignal[] = [];
    handleShutdownSignals((signal) => received.push(signal), {
      removeAllListeners: (signal) => listeners.set(signal, []),
      on: (signal, listener) => listeners.get(signal)?.push(listener),
    });
    for (const signal of SHUTDOWN_SIGNALS) {
      expect(listeners.get(signal)).toHaveLength(1);
      listeners.get(signal)?.[0]?.();
    }
    expect(received).toEqual(['SIGTERM', 'SIGINT']);
  });

  it('lets the graceful shutdown finish although the Strands harness exits on SIGTERM', async () => {
    // Without the replacement the harness's bash tool exits the process before the shutdown drains.
    const unhandled = await terminate('unhandled');
    expect(unhandled.output).not.toContain('drained');

    const handled = await terminate('handled');
    expect(handled.output).toContain('drained after SIGTERM');
    expect(handled.code).toBe(0);
  }, 30_000);
});
