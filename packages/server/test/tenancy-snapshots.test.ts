import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '@strands-agents/sdk';
import { registerSnapshotRoutes } from '../src/routes/snapshots.js';
import { SnapshotStore } from '../src/snapshots/store.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { testOrgContext } from './helpers/org-context.js';

const asA = testOrgContext('org-a', 'editor', 'user-a');
const asB = testOrgContext('org-b', 'editor', 'user-b');

describe('agent snapshots across organizations', () => {
  let app: FastifyInstance;
  let dir: string;
  let caller: OrgContext | undefined;
  /** Live agents keyed by `<organization>/<agent id>`, as an organization-aware executor would expose them. */
  const liveAgents = new Map<string, Agent>();

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tenancy-snapshots-'));
    liveAgents.set('org-a/exec-a:n1', new Agent({ id: 'agent-a', systemPrompt: 'org a secrets' }));
    liveAgents.set('org-b/exec-b:n1', new Agent({ id: 'agent-b', systemPrompt: 'org b prompt' }));
    const store = new SnapshotStore({ storageDir: dir });
    await store.init();
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerSnapshotRoutes(app, {
      store,
      getAgent: (agentId, organizationId) => liveAgents.get(`${organizationId}/${agentId}`) ?? null,
    });
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    liveAgents.clear();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function captureAsA(): Promise<string> {
    caller = asA;
    const response = await app.inject({ method: 'POST', url: '/api/snapshots', payload: { agentId: 'exec-a:n1' } });
    expect(response.statusCode).toBe(201);
    return (response.json() as { meta: { id: string } }).meta.id;
  }

  it('cannot capture another organization\'s live agent', async () => {
    caller = asB;
    const response = await app.inject({ method: 'POST', url: '/api/snapshots', payload: { agentId: 'exec-a:n1' } });
    expect(response.statusCode).toBe(404);
  });

  it('lists only the caller organization\'s snapshots', async () => {
    await captureAsA();
    caller = asB;
    expect((await app.inject({ method: 'GET', url: '/api/snapshots' })).json()).toEqual({ snapshots: [] });
    caller = asA;
    expect(((await app.inject({ method: 'GET', url: '/api/snapshots' })).json() as { snapshots: unknown[] }).snapshots).toHaveLength(1);
  });

  it('cannot restore another organization\'s snapshot into its own agent', async () => {
    const id = await captureAsA();
    caller = asB;
    const response = await app.inject({ method: 'POST', url: `/api/snapshots/${id}/restore`, payload: { agentId: 'exec-b:n1' } });
    expect(response.statusCode).toBe(404);
  });

  it('restores the organization\'s own snapshot', async () => {
    const id = await captureAsA();
    const response = await app.inject({ method: 'POST', url: `/api/snapshots/${id}/restore`, payload: { agentId: 'exec-a:n1' } });
    expect(response.statusCode).toBe(200);
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/snapshots' })).statusCode).toBe(401);
  });
});
