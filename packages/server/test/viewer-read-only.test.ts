import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { OrgRole } from '@promptsheon/shared';
import { VIEWER_WRITE_ROUTES, viewerReadOnly } from '../src/middleware/org-context.js';
import { testOrgContext } from './helpers/org-context.js';

const ROUTES_DIR = fileURLToPath(new URL('../src/routes/', import.meta.url));

describe('viewers are read-only', () => {
  let app: FastifyInstance;
  afterEach(async () => app.close());

  const build = async (role: OrgRole | undefined) => {
    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      if (role) request.orgContext = testOrgContext('org-1', role);
      done();
    });
    app.addHook('preHandler', viewerReadOnly());
    app.get('/api/datasets', async () => ({ read: true }));
    app.post('/api/datasets', async () => ({ written: true }));
    app.delete('/api/datasets/:id', async () => ({ deleted: true }));
    app.post('/api/eval/calibrate', async () => ({ computed: true }));
    app.post('/api/workspaces/:workspaceId/agent-specifications/diff', async () => ({ computed: true }));
    await app.ready();
  };

  it('lets a viewer read, and refuses every write that is not a pure computation', async () => {
    await build('viewer');
    expect((await app.inject({ method: 'GET', url: '/api/datasets' })).statusCode).toBe(200);
    const write = await app.inject({ method: 'POST', url: '/api/datasets', payload: {} });
    expect(write.statusCode).toBe(403);
    expect(write.json()).toEqual({ error: { code: 'INSUFFICIENT_ROLE', message: 'viewers have read-only access' } });
    expect((await app.inject({ method: 'DELETE', url: '/api/datasets/d1' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/eval/calibrate', payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/workspaces/ws1/agent-specifications/diff', payload: {} })).statusCode).toBe(200);
  });

  it.each(['admin', 'editor', 'approver'] as const)('leaves %s writes to the routes\' own checks', async (role) => {
    await build(role);
    expect((await app.inject({ method: 'POST', url: '/api/datasets', payload: {} })).statusCode).toBe(200);
  });

  it('leaves requests with no organization member to their own checks', async () => {
    await build(undefined);
    expect((await app.inject({ method: 'POST', url: '/api/datasets', payload: {} })).statusCode).toBe(200);
  });

  it('allows only routes that exist, so a renamed route cannot leave a stale exception', () => {
    const source = readdirSync(ROUTES_DIR).filter((file) => file.endsWith('.ts')).map((file) => readFileSync(`${ROUTES_DIR}${file}`, 'utf8')).join('\n');
    for (const route of VIEWER_WRITE_ROUTES) expect(source, route).toContain(`'${route}'`);
  });
});
