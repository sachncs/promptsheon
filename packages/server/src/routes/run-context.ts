import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readRunContext, type RunContextSources } from '../application/run-context.js';
import { requireOrgMember } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseParams } from './validate.js';

const ExecutionParamsSchema = z.object({ id: z.string().min(1).max(200) });

/**
 * Route for inspecting what one run of a capability received: each node's
 * system prompt, the recorded pieces of its prompt and its tool results.
 * Any member may read it, as they may read the run itself.
 */
export function registerRunContextRoutes(app: FastifyInstance, sources: RunContextSources): void {
  app.get('/api/executions/:id/context', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!params.ok) return;
    const context = readRunContext(sources, member.orgId, params.data.id);
    if (!context) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'execution not found' } });
    return reply.send(context);
  });
  registerRouteDoc({
    method: 'get', path: '/api/executions/{id}/context', tags: ['executions'], params: ExecutionParamsSchema,
    summary: 'What a run received: each node\'s system prompt, the recorded pieces of its prompt with their trust, and its tool calls with their results',
  });
}
