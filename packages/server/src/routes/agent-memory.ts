import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AgentMemoryService } from '../application/agent-memory-service.js';
import type { AuditChain } from '../audit/chain.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseParams } from './validate.js';

const ParamsSchema = z.object({
  workspaceId: z.string().trim().min(1).max(255),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
const MemoryParamsSchema = ParamsSchema.extend({ memoryId: z.string().uuid() });
/** Memories hold what runs for other people produced, so reading and removing them is for admins. */
const ADMINS = requireRole(['admin']);
/** Audit action of a removed memory. */
export const AGENT_MEMORY_REMOVED_ACTION = 'agent-memory.removed';

/**
 * Routes for inspecting what an agent version remembers in a workspace (each
 * memory with the run and person that wrote it, when, until when it is kept,
 * and whether runs read it back) and for removing one memory so no run reads
 * it back again. Every removal is written to the audit chain in the same
 * transaction as the removal; its content is not, since it is a run's output.
 */
export function registerAgentMemoryRoutes(
  app: FastifyInstance,
  memory: Pick<AgentMemoryService, 'inspect' | 'remove'>,
  audit: Pick<AuditChain, 'recordChange'>,
): void {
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

  app.delete('/api/workspaces/:workspaceId/agent-specifications/:hash/memories/:memoryId', { preHandler: ADMINS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, MemoryParamsSchema, request.params);
    if (!params.ok) return;
    const { workspaceId, hash, memoryId } = params.data;
    const removed = audit.recordChange(
      () => memory.remove(member.orgId, workspaceId, hash, memoryId),
      (gone) => gone
        ? {
          userId: member.userId,
          action: AGENT_MEMORY_REMOVED_ACTION,
          resource: 'agent-memory',
          details: JSON.stringify({ organizationId: member.orgId, workspaceId, agentHash: hash, memoryId, executionId: gone.executionId, outputHash: gone.outputHash, status: gone.status }),
          resourceKind: 'agent-memory',
          resourceId: memoryId,
          organizationId: member.orgId,
        }
        : null,
    );
    if (!removed) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'memory not found' } });
    return reply.code(204).send();
  });
  registerRouteDoc({
    method: 'delete', path: '/api/workspaces/{workspaceId}/agent-specifications/{hash}/memories/{memoryId}', tags: ['agent-specifications'], params: MemoryParamsSchema,
    summary: 'Remove one memory of an agent version so no run reads it back again; audited',
  });
}
