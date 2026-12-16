import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '@promptsheon/shared';
import { TraceRepo } from '../src/repos/trace.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  return db;
}

describe('TraceRepo', () => {
  let db: Database.Database;
  let repo: TraceRepo;

  beforeEach(() => {
    db = openDb();
    repo = new TraceRepo(db);
  });

  it('startRun + findById round-trips', () => {
    const run = repo.startRun({
      organizationId: '00000000-0000-4000-8000-000000000001',
      name: 'test trace',
      model: 'gpt-4',
      attributes: { foo: 'bar' },
    });
    expect(run.organizationId).toBe('00000000-0000-4000-8000-000000000001');
    expect(run.status).toBe('running');
    const fetched = repo.findById(run.id);
    expect(fetched?.name).toBe('test trace');
    expect(fetched?.attributes['foo']).toBe('bar');
  });

  it('findByIdInOrg does not cross tenant boundaries', () => {
    const run = repo.startRun({ organizationId: 'org-a', name: 'tenant trace' });
    expect(repo.findByIdInOrg(run.id, 'org-a')?.id).toBe(run.id);
    expect(repo.findByIdInOrg(run.id, 'org-b')).toBeNull();
  });

  it('addSpan + findSpansByRun returns children in time order', () => {
    const run = repo.startRun({ organizationId: 'org-1', name: 'rt' });
    const s1 = repo.addSpan({ traceRunId: run.id, name: 'first', kind: 'agent' });
    const s2 = repo.addSpan({ traceRunId: run.id, name: 'second', kind: 'llm' });
    expect(s1.name).toBe('first');
    expect(s2.name).toBe('second');
    const spans = repo.findSpansByRun(run.id);
    expect(spans.length).toBe(2);
    expect(spans[0]?.id).toBe(s1.id);
    expect(spans[1]?.id).toBe(s2.id);
    expect(spans[1]?.kind).toBe('llm');
  });

  it('finishSpan records status + duration', () => {
    const run = repo.startRun({ organizationId: 'org-1', name: 'dur' });
    const span = repo.addSpan({ traceRunId: run.id, name: 'op' });
    repo.finishSpan(span.id, { endTime: '2026-01-01T00:00:00.000Z', status: 'ok' });
    const spans = repo.findSpansByRun(run.id);
    expect(spans[0]?.status).toBe('ok');
    expect(spans[0]?.endTime).toBe('2026-01-01T00:00:00.000Z');
  });

  it('finalize aggregates token + cost from child spans', () => {
    const run = repo.startRun({ organizationId: 'org-1', name: 'totals' });
    repo.addSpan({ traceRunId: run.id, name: 'a', totalTokens: 100, costUsd: 0.001 });
    repo.addSpan({ traceRunId: run.id, name: 'b', totalTokens: 250, costUsd: 0.005 });
    repo.finalize(run.id, 'success');
    const fetched = repo.findById(run.id);
    expect(fetched?.status).toBe('success');
    expect(fetched?.totalTokens).toBe(350);
    expect(fetched?.totalCostUsd).toBeCloseTo(0.006, 5);
  });

  it('redacts sensitive span text and preserves explicit span ids', () => {
    const run = repo.startRun({ organizationId: 'org-a', name: 'redaction' });
    const span = repo.addSpan({
      id: 'span-fixed',
      traceRunId: run.id,
      name: 'model',
      inputText: 'token=secret email=a@example.com',
      outputText: 'safe',
    });
    expect(span.id).toBe('span-fixed');
    expect(span.inputText).toBe('token=[REDACTED] email=[REDACTED_EMAIL]');
  });

  it('listByOrg supports filters and pagination', () => {
    for (let i = 0; i < 5; i++) {
      const r = repo.startRun({ organizationId: 'org-A', name: `run-${i}`, environment: 'dev' });
      repo.finalize(r.id, 'success');
    }
    for (let i = 0; i < 3; i++) {
      const r = repo.startRun({ organizationId: 'org-B', name: `run-${i}`, environment: 'prod' });
      repo.finalize(r.id, 'success');
    }
    const orgA = repo.listByOrg('org-A', { page: 1, pageSize: 10 });
    expect(orgA.total).toBe(5);
    expect(orgA.items.every((r) => r.organizationId === 'org-A')).toBe(true);
    const envProd = repo.listByOrg('org-A', { environment: 'prod', page: 1, pageSize: 10 });
    expect(envProd.total).toBe(0);
    const onlyProd = repo.listByOrg('org-B', { environment: 'prod', page: 1, pageSize: 10 });
    expect(onlyProd.total).toBe(3);
  });

  it('rollupByOrg aggregates per day', () => {
    const today = new Date().toISOString().slice(0, 10);
    const r1 = repo.startRun({ organizationId: 'org-1', name: 'a', model: 'gpt-4' });
    repo.addSpan({ traceRunId: r1.id, name: 's1', totalTokens: 100, costUsd: 0.002 });
    repo.finalize(r1.id, 'success');
    const r2 = repo.startRun({ organizationId: 'org-1', name: 'b' });
    repo.addSpan({ traceRunId: r2.id, name: 's2', totalTokens: 50, costUsd: 0.001 });
    repo.finalize(r2.id, 'success');
    const rows = repo.rollupByOrg('org-1', { days: 7 });
    expect(rows.length).toBe(1);
    expect(rows[0]?.day).toBe(today);
    expect(rows[0]?.tokens).toBe(150);
    expect(rows[0]?.runs).toBe(2);
  });

  it('operationalSummary aggregates throughput, errors, cost, tokens, and models', () => {
    const success = repo.startRun({ organizationId: 'org-summary', name: 'success', model: 'provider/model-a' });
    repo.addSpan({ traceRunId: success.id, name: 'call', totalTokens: 120, costUsd: 0.004 });
    repo.finalize(success.id, 'success');
    const failure = repo.startRun({ organizationId: 'org-summary', name: 'failure', model: 'provider/model-a' });
    repo.finalize(failure.id, 'error');

    const summary = repo.operationalSummary('org-summary', 7);
    expect(summary.runs).toBe(2);
    expect(summary.errors).toBe(1);
    expect(summary.tokens).toBe(120);
    expect(summary.cost).toBeCloseTo(0.004, 6);
    expect(summary.models[0]).toMatchObject({ model: 'provider/model-a', runs: 2, errors: 1, tokens: 120 });
  });

  it('promptRiskByOrg groups agent metadata and emits bounded risk signals', () => {
    const risky = repo.startRun({
      organizationId: 'org-risk',
      name: 'execution:risky',
      actorId: 'actor-a',
      attributes: { agentHash: 'agent-risk' },
    });
    repo.addSpan({ traceRunId: risky.id, name: 'llm', totalTokens: 12_000, costUsd: 0.12 });
    repo.finalize(risky.id, 'error');
    const second = repo.startRun({
      organizationId: 'org-risk',
      name: 'execution:risky-2',
      actorId: 'actor-b',
      attributes: { agentHash: 'agent-risk' },
    });
    repo.finalize(second.id, 'error');
    repo.startRun({ organizationId: 'org-other', name: 'other', attributes: { agentHash: 'agent-risk' } });

    const rows = repo.promptRiskByOrg('org-risk', 30, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      promptKey: 'agent-risk',
      runs: 2,
      errors: 2,
      actors: 2,
      risk: 'high',
    });
    expect(rows[0]?.signals).toEqual(['error-rate', 'token-burn']);
  });

  describe('naming runs by the capability they ran', () => {
    /** One organization with capability `name`, whose version 2 is `manifestHash`. */
    function seedCapability(org: string, name: string, manifestHash: string): { capabilityId: string; versionId: string } {
      const capabilityId = `cap-${org}`;
      const versionId = `cv-${org}`;
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(org, org, org);
      db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES (?, ?, 'W', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(`ws-${org}`, org);
      db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(`p-${org}`, `ws-${org}`);
      db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(capabilityId, `p-${org}`, name);
      db.prepare("INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_at) VALUES (?, ?, 2, '{}', ?, CURRENT_TIMESTAMP)").run(versionId, capabilityId, manifestHash);
      db.prepare("INSERT INTO manifest_dag (id, capability_id, version, manifest_hash, manifest_json, created_at, organization_id) VALUES (?, ?, 2, ?, '{}', CURRENT_TIMESTAMP, ?)").run(`md-${org}`, capabilityId, manifestHash, org);
      return { capabilityId, versionId };
    }

    it('names a run by the version its execution record was submitted for', () => {
      const { capabilityId, versionId } = seedCapability('org-n', 'City namer', 'hash-n');
      const run = repo.startRun({ organizationId: 'org-n', name: 'manifest:000000000000' });
      db.prepare("INSERT INTO executions (id, capability_version_id, timestamp) VALUES ('exec-n', ?, CURRENT_TIMESTAMP)").run(versionId);
      repo.attachExecution(run.id, 'exec-n');

      expect(repo.findByIdInOrg(run.id, 'org-n')?.capability).toEqual({ id: capabilityId, name: 'City namer', version: 2 });
      expect(repo.listByOrg('org-n').items[0]?.capability).toEqual({ id: capabilityId, name: 'City namer', version: 2 });
    });

    it('names a run with no execution record yet by the manifest hash it ran', () => {
      const { capabilityId } = seedCapability('org-h', 'Review tagger', 'hash-h');
      const run = repo.startRun({ organizationId: 'org-h', name: 'manifest:hash-h', attributes: { manifestHash: 'hash-h' } });

      expect(repo.findByIdInOrg(run.id, 'org-h')?.capability).toEqual({ id: capabilityId, name: 'Review tagger', version: 2 });
    });

    it("never names a run by another organization's capability", () => {
      seedCapability('org-x', 'Secret capability', 'hash-x');
      const run = repo.startRun({ organizationId: 'org-y', name: 'manifest:hash-x', attributes: { manifestHash: 'hash-x' } });

      expect(repo.findByIdInOrg(run.id, 'org-y')?.capability).toBeNull();
    });
  });

  it('listByOrg sorts by cost, most expensive first, when asked', () => {
    const cheap = repo.startRun({ organizationId: 'org-c', name: 'cheap' });
    repo.finalize(cheap.id, 'success', { tokens: 10, costUsd: 0.0001 });
    const dear = repo.startRun({ organizationId: 'org-c', name: 'dear' });
    repo.finalize(dear.id, 'success', { tokens: 10, costUsd: 0.05 });
    const middle = repo.startRun({ organizationId: 'org-c', name: 'middle' });
    repo.finalize(middle.id, 'success', { tokens: 10, costUsd: 0.002 });

    expect(repo.listByOrg('org-c', { sort: 'cost' }).items.map((r) => r.name)).toEqual(['dear', 'middle', 'cheap']);
    expect(repo.listByOrg('org-c').items.map((r) => r.name)).toEqual(['middle', 'dear', 'cheap']);
  });
});
