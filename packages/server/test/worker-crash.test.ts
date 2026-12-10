import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { crashSteps, crashWorker } from './helpers/crash-steps.js';

const CHILD = fileURLToPath(new URL('./fixtures/crash-worker.ts', import.meta.url));

async function until(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition was not reached');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const markers = (path: string): string[] => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);

describe('worker crash', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('resumes a job whose worker process was killed mid-run from its checkpoints, on another worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'promptsheon-crash-'));
    dirs.push(dir);
    const dbPath = join(dir, 'queue.db');
    const markerPath = join(dir, 'steps.log');
    const setup = new Database(dbPath);
    setup.pragma('journal_mode = WAL');
    await runMigrations(setup);
    setup.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    setup.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    const jobs = new ExecutionJobRepo(setup);
    const job = jobs.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'crash-1' });

    const child = spawn(process.execPath, ['--import', 'tsx', CHILD, dbPath, markerPath], { stdio: 'ignore' });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    try {
      await until(() => markers(markerPath).includes('b'), 15_000);
    } finally {
      child.kill('SIGKILL');
    }
    expect(await exited).toBe('SIGKILL');
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'running', leaseOwner: 'doomed-worker' });

    const survivor = crashWorker(dbPath, 'survivor', crashSteps(markerPath, false));
    survivor.worker.start();
    try {
      await until(() => jobs.get('org1', job.id).state === 'completed', 10_000);
    } finally {
      await survivor.worker.stop();
      survivor.db.close();
    }

    // Step A's checkpoint survived the kill, so only the interrupted step ran again.
    expect(markers(markerPath)).toEqual(['a', 'b', 'b']);
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'completed', attempts: 2 });
    setup.close();
  }, 30_000);
});
