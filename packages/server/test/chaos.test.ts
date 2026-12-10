import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { OrgRole } from '@promptsheon/shared';
import { ChaosConfig, ChaosFailureError } from '../src/hardening/chaos.js';
import { registerChaosRoutes } from '../src/routes/chaos.js';
import { testOrgContext } from './helpers/org-context.js';
import { buildExecutorHarness, claudeAdapter, claudeNode } from './helpers/executor-harness.js';
import { buildManifest } from './helpers/manifest.js';
import { startClaude } from './helpers/claude.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';

const ORG_A = 'org-a';
const ORG_B = 'org-b';

describe('ChaosConfig', () => {
  it('injects a failure for a node of one organization', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'node-a', { kind: 'crash', message: 'kaboom' });
    const spec = chaos.shouldFail('node-a', ORG_A);
    expect(spec?.kind).toBe('crash');
    expect(spec?.message).toBe('kaboom');
  });

  it('never fails a node of another organization with the same id', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'node-a', { kind: 'crash' });
    expect(chaos.shouldFail('node-a', ORG_B)).toBeNull();
    expect(chaos.list(ORG_B)).toEqual([]);
    expect(chaos.clear(ORG_B, 'node-a')).toBe(false);
    expect(chaos.shouldFail('node-a', ORG_A)).not.toBeNull();
  });

  it('never fails a run that belongs to no organization', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'node-a', { kind: 'crash' });
    expect(chaos.shouldFail('node-a')).toBeNull();
    expect(chaos.shouldFail('node-a', ORG_A)).not.toBeNull();
  });

  it('returns null for non-injected nodes', () => {
    expect(new ChaosConfig().shouldFail('node-x', ORG_A)).toBeNull();
  });

  it('clear() removes an injection', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'node-a', { kind: 'crash' });
    expect(chaos.clear(ORG_A, 'node-a')).toBe(true);
    expect(chaos.shouldFail('node-a', ORG_A)).toBeNull();
    expect(chaos.list(ORG_A)).toEqual([]);
  });

  it('clear() returns false when nothing to clear', () => {
    expect(new ChaosConfig().clear(ORG_A, 'nope')).toBe(false);
  });

  it('hitCount auto-clears after N fires', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'a', { kind: 'crash', hitCount: 2 });
    expect(chaos.shouldFail('a', ORG_A)).not.toBeNull();
    expect(chaos.shouldFail('a', ORG_A)).not.toBeNull();
    expect(chaos.shouldFail('a', ORG_A)).toBeNull();
    expect(chaos.list(ORG_A)).toEqual([]);
  });

  it('list() returns the active injections of one organization', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'a', { kind: 'crash', message: 'm1' });
    chaos.inject(ORG_A, 'b', { kind: 'timeout', delayMs: 100 });
    chaos.inject(ORG_B, 'c', { kind: 'crash' });
    const map = new Map(chaos.list(ORG_A).map((l) => [l.nodeId, l.spec]));
    expect([...map.keys()].sort()).toEqual(['a', 'b']);
    expect(map.get('a')?.message).toBe('m1');
    expect(map.get('b')?.delayMs).toBe(100);
  });

  it('overwrites a prior injection for the same node', () => {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'a', { kind: 'crash' });
    chaos.inject(ORG_A, 'a', { kind: 'rate-limit', message: 'limit' });
    const spec = chaos.shouldFail('a', ORG_A);
    expect(spec?.kind).toBe('rate-limit');
    expect(spec?.message).toBe('limit');
  });
});

describe('ChaosFailureError', () => {
  it('captures nodeId and spec', () => {
    const err = new ChaosFailureError('a', { kind: 'crash', message: 'm' });
    expect(err.name).toBe('ChaosFailureError');
    expect(err.nodeId).toBe('a');
    expect(err.spec.kind).toBe('crash');
    expect(err.message).toContain('chaos');
    expect(err.message).toContain('a');
    expect(err.message).toContain('m');
  });
});

describe('chaos admin routes', () => {
  let app: FastifyInstance;
  let chaos: ChaosConfig;

  async function setup(orgId: string | undefined, role: OrgRole = 'admin'): Promise<void> {
    app = Fastify({ logger: false });
    chaos = new ChaosConfig();
    app.addHook('preHandler', async (request) => {
      if (orgId) request.orgContext = testOrgContext(orgId, role);
    });
    registerChaosRoutes(app, { chaos });
    await app.ready();
  }

  afterEach(async () => { await app.close(); });

  it('inject stores the spec under the caller organization only', async () => {
    await setup(ORG_A);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/chaos/inject',
      payload: { nodeId: 'a', kind: 'crash', message: 'm' },
    });
    expect(res.statusCode).toBe(200);
    expect(chaos.shouldFail('a', ORG_A)?.kind).toBe('crash');
    expect(chaos.shouldFail('a', ORG_B)).toBeNull();
  });

  it('clear removes the caller organization injection', async () => {
    await setup(ORG_A);
    chaos.inject(ORG_A, 'a', { kind: 'crash' });
    const res = await app.inject({ method: 'POST', url: '/api/admin/chaos/clear', payload: { nodeId: 'a' } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { removed: boolean }).removed).toBe(true);
    expect(chaos.shouldFail('a', ORG_A)).toBeNull();
  });

  it('clear cannot remove another organization injection', async () => {
    await setup(ORG_A);
    chaos.inject(ORG_B, 'a', { kind: 'crash' });
    const res = await app.inject({ method: 'POST', url: '/api/admin/chaos/clear', payload: { nodeId: 'a' } });
    expect((res.json() as { removed: boolean }).removed).toBe(false);
    expect(chaos.shouldFail('a', ORG_B)).not.toBeNull();
  });

  it('list returns only the caller organization injections', async () => {
    await setup(ORG_A);
    chaos.inject(ORG_A, 'a', { kind: 'crash' });
    chaos.inject(ORG_B, 'b', { kind: 'crash' });
    const res = await app.inject({ method: 'GET', url: '/api/admin/chaos/list' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { injections: Array<{ nodeId: string }> };
    expect(body.injections.map((injection) => injection.nodeId)).toEqual(['a']);
  });

  it('refuses a member who is not an organization admin', async () => {
    await setup(ORG_A, 'editor');
    const res = await app.inject({ method: 'POST', url: '/api/admin/chaos/inject', payload: { nodeId: 'a', kind: 'crash' } });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    expect(chaos.list(ORG_A)).toEqual([]);
  });

  it('refuses a caller without an organization context', async () => {
    await setup(undefined);
    const res = await app.inject({ method: 'GET', url: '/api/admin/chaos/list' });
    expect(res.statusCode).toBe(401);
  });

  it('invalid body returns 422', async () => {
    await setup(ORG_A);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/chaos/inject',
      payload: { nodeId: '', kind: 'unknown-kind' },
    });
    expect(res.statusCode).toBe(422);
  });
});

describe('executor fault injection', () => {
  let replay: ClaudeReplay;
  beforeEach(async () => { replay = await startClaude('chaos'); });
  afterEach(async () => { await replay.close(); });

  async function run(organizationId: string): Promise<{ status: string; error?: string | undefined }> {
    const chaos = new ChaosConfig();
    chaos.inject(ORG_A, 'n1', { kind: 'crash', message: 'injected' });
    const { executor } = buildExecutorHarness({ chaos, modelAdapter: claudeAdapter(replay) });
    const node = claudeNode('n1', 'Reply with the single word ok.', { maxTokens: 16 });
    const trace = await executor.execute('hash', buildManifest([node]), { executionId: `e-${organizationId}`, inputs: {}, organizationId });
    return { status: trace.status, error: trace.error };
  }

  it('fails the injected node in a run of the organization that injected it', async () => {
    const result = await run(ORG_A);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('injected');
    expect(replay.requests).toHaveLength(0);
  });

  it('runs the same node normally for another organization', async () => {
    expect(await run(ORG_B)).toMatchObject({ status: 'completed' });
    expect(replay.requests).toHaveLength(1);
  });
});
