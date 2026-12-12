import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { BUILTIN_TOOL_SPECS, KnowledgeConceptInputSchema, PLATFORM_TOOL_SPECS } from '@promptsheon/shared';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { AuditChain } from '../src/audit/chain.js';
import { buildRepos } from '../src/repos/factory.js';
import { createPlatformToolAdapters } from '../src/tools/platform.js';
import { ToolRegistry } from '../src/application/execution-ports.js';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { createBuiltinToolAdapters } from '../src/tools/builtin.js';
import { createKnowledgeToolAdapters, KNOWLEDGE_READ_BODY_CHARS } from '../src/tools/knowledge.js';
import { buildTestDb } from './helpers/db.js';

const allow = { authorize: () => true };

function context(organizationId: string) {
  return { organizationId, executionId: 'execution-1', signal: new AbortController().signal };
}

describe('knowledge tools', () => {
  let db: Database.Database;
  let service: KnowledgeService;
  let registry: ToolRegistry;

  beforeEach(() => {
    db = buildTestDb();
    service = new KnowledgeService({ repo: new KnowledgeRepo(db), now: () => new Date('2026-12-10T00:00:00Z') });
    registry = new ToolRegistry();
    for (const tool of [...createBuiltinToolAdapters(), ...createKnowledgeToolAdapters(service)]) registry.register(tool);
    const author = (fields: Record<string, unknown>, asDraft = false) =>
      service.author('org-a', KnowledgeConceptInputSchema.parse({ type: 'Policy', ...fields }), 'human:alice', { asDraft });
    author({ id: 'products/plan', title: 'Plan' });
    author({ id: 'products/zephyr', title: 'Zephyr plan', relations: [{ type: 'is_a', target: 'products/plan' }] });
    author({ id: 'policies/refunds', title: 'Refund policy', aliases: ['money back'], body: 'Zephyr refunds within 17 days.', relations: [{ type: 'governs', target: 'products/zephyr' }] });
    author({ id: 'policies/secret-draft', title: 'Draft refund change', body: 'Refunds within 90 days.' }, true);
    author({ id: 'policies/long', title: 'Long policy', body: 'x'.repeat(KNOWLEDGE_READ_BODY_CHARS + 10) });
  });
  afterEach(() => db.close());

  it('covers every tool in the shared catalog, platform tools included', () => {
    const repos = buildRepos(db);
    const platform = createPlatformToolAdapters({
      capabilities: repos.capability, releases: repos.release, executions: repos.execution, evals: repos.eval, datasets: repos.dataset,
      proposals: repos.decisions, governor: new AutonomyGovernor({ store: repos.decisions, audit: new AuditChain(db, false) }),
    });
    for (const tool of platform) registry.register(tool);
    for (const name of Object.keys(BUILTIN_TOOL_SPECS)) expect(registry.get(name)).not.toBeNull();
    expect(Object.keys(BUILTIN_TOOL_SPECS)).toEqual(expect.arrayContaining(Object.keys(PLATFORM_TOOL_SPECS)));
  });

  it('searches by alias and never surfaces drafts', async () => {
    const result = await registry.invoke('knowledge.search', { query: 'money back' }, context('org-a'), allow) as { results: Array<{ id: string; trustTier: string }> };
    expect(result.results.map((hit) => hit.id)).toEqual(['policies/refunds']);
    const refunds = await registry.invoke('knowledge.search', { query: 'refund' }, context('org-a'), allow) as { results: Array<{ id: string }> };
    expect(refunds.results.map((hit) => hit.id)).not.toContain('policies/secret-draft');
    await expect(registry.invoke('knowledge.read', { id: 'policies/secret-draft' }, context('org-a'), allow)).resolves.toMatchObject({ found: false });
  });

  it('reads a concept with its relations, provenance identity and a bounded body', async () => {
    const read = await registry.invoke('knowledge.read', { id: '/products/zephyr.md' }, context('org-a'), allow);
    expect(read).toMatchObject({
      found: true,
      id: 'products/zephyr',
      trustTier: 'unverified',
      broader: [{ type: 'is_a', id: 'products/plan', title: 'Plan' }],
      referencedBy: [{ type: 'governs', id: 'policies/refunds', title: 'Refund policy' }],
      revision: 1,
    });
    expect((read as { contentHash: string }).contentHash).toMatch(/^[0-9a-f]{64}$/);
    const long = await registry.invoke('knowledge.read', { id: 'policies/long' }, context('org-a'), allow) as { body: string; bodyTruncated?: boolean };
    expect(long.body).toHaveLength(KNOWLEDGE_READ_BODY_CHARS);
    expect(long.bodyTruncated).toBe(true);
  });

  it('browses progressively from the root', async () => {
    await expect(registry.invoke('knowledge.browse', {}, context('org-a'), allow)).resolves.toMatchObject({
      path: '',
      directories: [{ path: 'policies', conceptCount: 2 }, { path: 'products', conceptCount: 2 }],
      concepts: [],
    });
  });

  it('isolates organizations and validates input', async () => {
    const other = await registry.invoke('knowledge.search', { query: 'refund' }, context('org-b'), allow) as { results: unknown[]; note?: string };
    expect(other.results).toEqual([]);
    expect(other.note).toMatch(/No reviewed concept/);
    await expect(registry.invoke('knowledge.read', { id: 'policies/refunds' }, context('org-b'), allow)).resolves.toMatchObject({ found: false });
    await expect(registry.invoke('knowledge.search', { query: '' }, context('org-a'), allow)).rejects.toThrow(/input is invalid/);
    await expect(registry.invoke('knowledge.search', { query: 'x', extra: 1 }, context('org-a'), allow)).rejects.toThrow(/input is invalid/);
  });
});
