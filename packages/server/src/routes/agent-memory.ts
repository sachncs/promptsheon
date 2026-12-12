import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AgentMemoryService } from '../application/agent-memory-service.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseParams } from './validate.js';

const ParamsSchema = z.object({
  workspaceId: z.string().trim().min(1).max(255),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Memories hold what runs for other people produced, so reading them is for admins. */
const ADMINS = requireRole(['admin']);

/**
 * Route for inspecting what an agent version remembers in a workspace:
 * each memory with the run and person that wrote it, when, until when it is
 * kept, and whether runs read it back.
 */
export function registerAgentMemoryRoutes(app: FastifyInstance, memory: Pick<AgentMemoryService, 'inspect'>): void {
  app.get('/api/workspaces/:workspaceId/agent-specifications/:hash/memories', { preHandler: ADMINS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, ParamsSchema, request.params);
    if (!params.ok) return;
    return reply.send({ items: memory.inspect(member.orgId, params.data.workspaceId, params.data.hash) });
  });
  registerRouteDoc({
    method: 'get', path: '/api/workspaces/{workspaceId}/agent-specifications/{hash}/memories', tags: ['agent-specifications'], params: ParamsSchema,
    summary: 'What an agent version remembers in a workspace, newest first: each memory with the run and person that wrote it and whether runs read it back',
  });
}
