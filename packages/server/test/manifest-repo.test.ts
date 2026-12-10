import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { ManifestRepo, computeManifestHash, computeManifestHashFromJson } from '../src/repos/manifest.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Manifest, MigrationSql } from '@promptsheon/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations(): MigrationSql[] {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.up.sql'));
  return files
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

function buildValidManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    id: 'm1',
    version: 1,
    prompt: { systemPrompt: 'You are helpful.', userTemplate: '{{input}}' },
    model: { provider: 'openai', modelId: 'gpt-4', temperature: 0.7, maxTokens: 4096 },
    runtime: {
      timeoutMs: 30000,
      nodeTimeoutMs: 10000,
      totalTimeoutMs: 300000,
      maxRetries: 3,
      canaryPercent: 0,
      concurrencyLimit: 10,
    },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: {},
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('computeManifestHash', () => {
  it('produces a 64-char hex SHA-256', () => {
    const h = computeManifestHash(buildValidManifest());
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same content', () => {
    const m1 = buildValidManifest();
    const m2 = buildValidManifest();
    expect(computeManifestHash(m1)).toBe(computeManifestHash(m2));
  });

  it('changes when content changes', () => {
    const m1 = buildValidManifest();
    const m2 = buildValidManifest({ version: 2 });
    expect(computeManifestHash(m1)).not.toBe(computeManifestHash(m2));
  });

  it('ignores JSON formatting and key order at every nesting level', () => {
    const first = '{"id":"m1","nested":{"z":1,"a":[{"b":2,"a":1}]}}';
    const second = '{ "nested": { "a": [ { "a": 1, "b": 2 } ], "z": 1 }, "id": "m1" }';
    expect(computeManifestHashFromJson(first)).toBe(computeManifestHashFromJson(second));
  });
});

describe('ManifestRepo', () => {
  let db: ReturnType<typeof Database>;
  let repo: ManifestRepo;
  const NOW = '2026-01-01T00:00:00Z';

  function seedOrganization(org: string, capability: string): void {
    db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(org, org, org, NOW, NOW);
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES (?, ?, 'W', '', ?, ?)").run(`ws-${org}`, org, NOW, NOW);
    db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', ?, ?)").run(`proj-${org}`, `ws-${org}`, NOW, NOW);
    db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', ?, ?)").run(capability, `proj-${org}`, NOW, NOW);
  }

  function twoNodeManifest(capabilityId?: string): Manifest {
    const leaf = buildValidManifest({ id: 'leaf', version: 1 });
    return buildValidManifest({
      nodes: [
        { id: 'a', name: 'N', description: '', goal: 'g', manifest: leaf, dependsOn: [], preGuardrails: [], postGuardrails: [], observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true }, hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false }, retry: { kind: 'exponential', maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10000 }, conversationManager: { kind: 'sliding-window', windowSize: 20 }, state: { enabled: false, type: 'stateless' }, limits: {} },
        { id: 'b', name: 'N', description: '', goal: 'g', manifest: leaf, dependsOn: ['a'], preGuardrails: [], postGuardrails: [], observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true }, hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false }, retry: { kind: 'exponential', maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10000 }, conversationManager: { kind: 'sliding-window', windowSize: 20 }, state: { enabled: false, type: 'stateless' }, limits: {} },
      ],
      edges: [{ from: 'a', to: 'b', mapping: { x: 'y' } }],
      metadata: capabilityId ? { capabilityId } : {},
    });
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    seedOrganization('org-1', 'cap1');
    seedOrganization('org-2', 'cap2');
    repo = new ManifestRepo(db);
  });

  afterEach(() => db.close());

  describe('create + findByHashInOrg', () => {
    it('reads back nodes and edges exactly as stored', () => {
      const manifest = twoNodeManifest('cap1');
      const hash = repo.create(manifest, 'org-1', { goal: 'g', createdBy: 'alice' });
      expect(hash).toBe(computeManifestHash(manifest));
      expect(repo.findByHashInOrg(hash!, 'org-1')).toEqual(manifest);
    });

    it('is idempotent: storing the same content again keeps one row', () => {
      const manifest = buildValidManifest({ metadata: { capabilityId: 'cap1' } });
      const first = repo.create(manifest, 'org-1', { goal: 'g', createdBy: 'alice' });
      expect(repo.create(manifest, 'org-1', { goal: 'other', createdBy: 'bob' })).toBe(first);
      expect(db.prepare('SELECT COUNT(*) AS n FROM manifest_dag').get()).toEqual({ n: 1 });
    });

    it("refuses a capability the organization does not own", () => {
      const manifest = buildValidManifest({ metadata: { capabilityId: 'cap2' } });
      expect(repo.create(manifest, 'org-1', { createdBy: 'alice' })).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS n FROM manifest_dag').get()).toEqual({ n: 0 });
    });

    it('keeps a draft visible only to the organization that saved it', () => {
      const hash = repo.create(buildValidManifest(), 'org-1', { createdBy: 'alice' })!;
      expect(repo.findByHashInOrg(hash, 'org-1')).not.toBeNull();
      expect(repo.findByHashInOrg(hash, 'org-2')).toBeNull();
    });

    it('stores identical content of two organizations as separate manifests', () => {
      const manifest = buildValidManifest();
      const hash = repo.create(manifest, 'org-1', { createdBy: 'alice' })!;
      expect(repo.create(manifest, 'org-2', { createdBy: 'bob' })).toBe(hash);
      expect(db.prepare('SELECT organization_id FROM manifest_dag ORDER BY organization_id').all()).toEqual([
        { organization_id: 'org-1' },
        { organization_id: 'org-2' },
      ]);
    });
  });

  describe('registerFromRaw', () => {
    it('reads back the nodes of a manifest registered from raw JSON', () => {
      const manifest = twoNodeManifest();
      const manifestJson = JSON.stringify(manifest);
      const manifestHash = computeManifestHashFromJson(manifestJson);
      repo.registerFromRaw({ organizationId: 'org-1', capabilityId: 'cap1', version: 1, manifestHash, manifestJson });
      expect(repo.findByHashInOrg(manifestHash, 'org-1')?.nodes.map((node) => node.id)).toEqual(['a', 'b']);
    });

    it('attaches a draft to a capability but never moves a manifest between capabilities', () => {
      const manifest = buildValidManifest();
      const manifestJson = JSON.stringify(manifest);
      const manifestHash = repo.create(manifest, 'org-1', { createdBy: 'alice' })!;
      const capabilityOf = () => (db.prepare('SELECT capability_id FROM manifest_dag WHERE manifest_hash = ?').get(manifestHash) as { capability_id: string | null }).capability_id;
      expect(capabilityOf()).toBeNull();

      repo.registerFromRaw({ organizationId: 'org-1', capabilityId: 'cap1', version: 1, manifestHash, manifestJson });
      expect(capabilityOf()).toBe('cap1');

      db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap1b', 'proj-org-1', 'C', '', ?, ?)").run(NOW, NOW);
      repo.registerFromRaw({ organizationId: 'org-1', capabilityId: 'cap1b', version: 2, manifestHash, manifestJson: '{"replaced":true}' });
      expect(capabilityOf()).toBe('cap1');
      expect(repo.findByHashInOrg(manifestHash, 'org-1')).toEqual(manifest);
    });
  });

  describe('approvals', () => {
    it('records approval votes', () => {
      const hash = repo.create(buildValidManifest({ metadata: { capabilityId: 'cap1' } }), 'org-1', { goal: 'g', createdBy: 'alice' })!;
      repo.upsertApproval(hash, 'org-1', 'user1', 'approve');
      repo.upsertApproval(hash, 'org-1', 'user2', 'approve');
      expect(repo.findApprovals(hash, 'org-1')).toHaveLength(2);
      expect(repo.countDistinctApprovers(hash, 'org-1')).toBe(2);
    });

    it('overwrites prior vote on re-vote', () => {
      const hash = repo.create(buildValidManifest({ metadata: { capabilityId: 'cap1' } }), 'org-1', { goal: 'g', createdBy: 'alice' })!;
      repo.upsertApproval(hash, 'org-1', 'user1', 'approve');
      repo.upsertApproval(hash, 'org-1', 'user1', 'reject');
      expect(repo.countDistinctApprovers(hash, 'org-1')).toBe(0);
      expect(repo.findApprovals(hash, 'org-1')[0]?.vote).toBe('reject');
    });

    it('throws on missing manifest hash', () => {
      expect(() => repo.upsertApproval('nonexistent', 'org-1', 'user1', 'approve')).toThrow();
    });

    it("keeps each organization's votes on identical content apart", () => {
      const manifest = buildValidManifest();
      const hash = repo.create(manifest, 'org-1', { createdBy: 'alice' })!;
      repo.create(manifest, 'org-2', { createdBy: 'bob' });
      repo.upsertApproval(hash, 'org-1', 'user1', 'approve');
      repo.upsertApproval(hash, 'org-1', 'user2', 'approve');

      expect(repo.findApprovals(hash, 'org-2')).toEqual([]);
      expect(repo.countDistinctApprovers(hash, 'org-2')).toBe(0);
      expect(() => repo.upsertApproval(hash, 'org-3', 'user3', 'approve')).toThrow();
    });
  });

  describe('nodeRuns', () => {
    it('records a node run', () => {
      const id = repo.recordNodeRun({
        manifestHash: 'h',
        nodeId: 'root',
        executionId: 'exec1',
        startedAt: NOW,
        endedAt: '2026-01-01T00:01:00Z',
        latencyMs: 60000,
        costUsd: 0.05,
        totalTokens: 100,
        status: 'completed',
      });
      expect(db.prepare('SELECT node_id, cost_usd, status FROM node_runs WHERE id = ?').get(id)).toEqual({ node_id: 'root', cost_usd: 0.05, status: 'completed' });
    });
  });

  describe('ensureCutover (hard cutover migration)', () => {
    function insertLegacyVersion(id: string, capabilityId: string, version: number, systemPrompt: string): void {
      db.prepare(`
        INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_by, created_at)
        VALUES (?, ?, ?, ?, '', 'legacy', '2026-01-01T00:00:00Z')
      `).run(id, capabilityId, version, JSON.stringify({ systemPrompt }));
    }

    it('migrates rows with empty manifest_hash', () => {
      insertLegacyVersion('cv1', 'cap1', 1, 'You are helpful');
      insertLegacyVersion('cv2', 'cap1', 2, 'You are smart');

      const report = repo.ensureCutover({ createdBy: 'cutover' });
      expect(report.scanned).toBe(2);
      expect(report.migrated).toBe(2);
      expect(report.skipped).toBe(0);
      expect(report.errors).toHaveLength(0);

      const v1 = db.prepare("SELECT manifest_hash FROM capability_versions WHERE id = 'cv1'").get() as { manifest_hash: string };
      const v2 = db.prepare("SELECT manifest_hash FROM capability_versions WHERE id = 'cv2'").get() as { manifest_hash: string };
      expect(v1.manifest_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(v2.manifest_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is idempotent: second run finds nothing to migrate', () => {
      insertLegacyVersion('cv1', 'cap1', 1, 'x');
      repo.ensureCutover({ createdBy: 'cutover' });
      const second = repo.ensureCutover({ createdBy: 'cutover' });
      expect(second.scanned).toBe(0);
      expect(second.migrated).toBe(0);
    });

    it('skips rows that already have manifest_hash', () => {
      db.prepare(`
        INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_by, created_at)
        VALUES ('cv1', 'cap1', 1, '{}', 'existing-hash', 'legacy', '2026-01-01T00:00:00Z')
      `).run();
      const report = repo.ensureCutover({ createdBy: 'cutover' });
      expect(report.scanned).toBe(0);
      expect(report.migrated).toBe(0);
    });

    it('handles malformed JSON gracefully', () => {
      db.prepare(`
        INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_by, created_at)
        VALUES ('cv1', 'cap1', 1, 'NOT-VALID-JSON', '', 'legacy', '2026-01-01T00:00:00Z')
      `).run();
      const report = repo.ensureCutover({ createdBy: 'cutover' });
      expect(report.scanned).toBe(1);
      expect(report.migrated).toBe(1);
    });
  });
});
