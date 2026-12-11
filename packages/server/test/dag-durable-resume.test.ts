import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { manifestRunWorker, recordedModelCalls } from './helpers/crash-steps.js';
import { claudeNode } from './helpers/executor-harness.js';
import { buildManifest, storeManifest } from './helpers/manifest.js';

const CHILD = fileURLToPath(new URL('./fixtures/manifest-run-crash-worker.ts', import.meta.url));

async function until(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition was not reached');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('durable manifest runs', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('resumes a three-node DAG whose worker process was killed in the last node, re-running only that node', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'promptsheon-dag-crash-'));
    dirs.push(dir);
    const dbPath = join(dir, 'queue.db');
    const markerPath = join(dir, 'model-calls.log');
    const setup = new Database(dbPath);
    setup.pragma('journal_mode = WAL');
    await runMigrations(setup);
    setup.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    setup.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws1', 'org1', 'WS', '', '2026-01-01', '2026-01-01')").run();
    setup.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj1', 'ws1', 'P', '', '2026-01-01', '2026-01-01')").run();
    setup.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap1', 'proj1', 'C', '', '2026-01-01', '2026-01-01')").run();
    const manifestHash = storeManifest(new ManifestRepo(setup), buildManifest(
      [claudeNode('a', 'first'), claudeNode('b', 'second'), claudeNode('c', 'third')],
      [{ from: 'a', to: 'b', mapping: {} }, { from: 'b', to: 'c', mapping: {} }],
    ), 'org1');
    const jobs = new ExecutionJobRepo(setup);
    const job = jobs.enqueue({
      id: 'run-1',
      organizationId: 'org1',
      manifestRun: { manifestHash, environment: 'prod', releaseId: null, preview: true, traceId: null },
      inputHash: 'i'.repeat(64),
      inputJson: '{"question":"route this"}',
      idempotencyKey: 'manifest-run:run-1',
    });

    const child = spawn(process.execPath, ['--import', 'tsx', CHILD, dbPath, markerPath, 'third'], { stdio: 'ignore' });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    try {
      await until(() => recordedModelCalls(markerPath).some((call) => call.node === 'third'), 15_000);
    } finally {
      child.kill('SIGKILL');
    }
    expect(await exited).toBe('SIGKILL');
    expect(jobs.get('org1', job.id)).toMatchObject({ state: 'running', leaseOwner: 'doomed-worker' });
    // The dead attempt wrote no execution record: the run has not ended.
    expect(setup.prepare('SELECT COUNT(*) AS count FROM executions').get()).toEqual({ count: 0 });

    const survivor = manifestRunWorker(dbPath, 'survivor', markerPath);
    try {
      await until(() => jobs.get('org1', job.id).state === 'completed', 10_000);
    } finally {
      await survivor.worker.stop();
      survivor.db.close();
    }

    // Nodes a and b were checkpointed before the kill, so only node c ran again,
    // and it received node b's output exactly as the first attempt produced it.
    const calls = recordedModelCalls(markerPath);
    expect(calls.map((call) => call.node)).toEqual(['first', 'second', 'third', 'third']);
    expect(calls.at(-1)?.input).toContain('second output');
    const finished = jobs.get('org1', job.id);
    expect(finished.attempts).toBe(2);
    const trace = JSON.parse(finished.resultJson ?? '{}') as { status: string; nodeResults: Record<string, { status: string; output: string }> };
    expect(trace.status).toBe('completed');
    expect(Object.fromEntries(Object.entries(trace.nodeResults).map(([id, node]) => [id, node.output]))).toEqual({
      a: 'first output',
      b: 'second output',
      c: 'third output',
    });
    expect(jobs.listAttempts('org1', job.id).map((attempt) => [attempt.workerId, attempt.outcome])).toEqual([
      ['doomed-worker', 'lease-expired'],
      ['survivor', 'completed'],
    ]);
    // One execution record, written by the attempt that ended the run.
    expect(setup.prepare('SELECT COUNT(*) AS count FROM executions').get()).toEqual({ count: 1 });
    setup.close();
  }, 30_000);
});
