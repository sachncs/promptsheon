import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NO_REACH, ToolRegistry } from '../src/application/execution-ports.js';
import { PermissionSimulator, type SimulatedToolDecision } from '../src/application/permission-simulator.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerPermissionRoutes } from '../src/routes/permissions.js';
import { createBuiltinToolAdapters } from '../src/tools/builtin.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTool, productionToolPolicy } from './helpers/executor-harness.js';
import { testOrgContext } from './helpers/org-context.js';

const NONE = { network: 'none', filesystem: 'none', secrets: 'none' } as const;

describe('POST /api/permissions/simulate', () => {
  let app: FastifyInstance;
  let caller: OrgContext | undefined;

  beforeEach(async () => {
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);
    registry.register({ ...buildTool('web.fetch'), reach: { ...NO_REACH, network: 'restricted' } });
    const { reach: _undeclared, ...legacy } = buildTool('legacy.tool');
    registry.register(legacy);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerPermissionRoutes(app, new PermissionSimulator(registry, productionToolPolicy()));
    await app.ready();
    caller = testOrgContext('org-1', 'viewer');
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
  });

  const simulate = async (payload: object) => {
    const response = await app.inject({ method: 'POST', url: '/api/permissions/simulate', payload });
    return { status: response.statusCode, decisions: response.json<{ decisions?: SimulatedToolDecision[] }>().decisions ?? [] };
  };
  const verdicts = (decisions: SimulatedToolDecision[]) => Object.fromEntries(decisions.map((decision) => [decision.tool, [decision.allowed, decision.policies]]));

  it('shows, for every registered tool, what the production policy would decide and which rule decides it', async () => {
    const { status, decisions } = await simulate({ tools: ['json.parse', 'web.fetch', 'legacy.tool'], ...NONE });

    expect(status).toBe(200);
    expect(verdicts(decisions)).toEqual({
      'json.parse': [true, ['agent-calls-declared-tool']],
      'legacy.tool': [false, ['tool-filesystem-beyond-agent', 'tool-network-beyond-agent', 'tool-secrets-beyond-agent']],
      'text.length': [false, []],
      'web.fetch': [false, ['tool-network-beyond-agent']],
    });
    expect(decisions.find((decision) => decision.tool === 'legacy.tool')).toMatchObject({ declaresReach: false, reach: { network: 'unrestricted', filesystem: 'workspace', secrets: 'declared' } });
    expect(decisions.find((decision) => decision.tool === 'web.fetch')).toMatchObject({ declaresReach: true, reach: { network: 'restricted' } });
  });

  it('allows a tool once the permissions reach as far as it does', async () => {
    const { decisions } = await simulate({ tools: ['web.fetch'], ...NONE, network: 'restricted' });
    expect(verdicts(decisions)['web.fetch']).toEqual([true, ['agent-calls-declared-tool']]);
  });

  it('refuses a caller without an organization and permissions it cannot read', async () => {
    expect((await simulate({ tools: [], ...NONE, network: 'everywhere' })).status).toBe(422);
    expect((await simulate({ tools: [], ...NONE, extra: true })).status).toBe(422);
    caller = undefined;
    expect((await simulate({ tools: [], ...NONE })).status).toBe(401);
  });
});
