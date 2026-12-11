import type { FastifyInstance } from 'fastify';
import { SimulatePermissionsSchema } from '@promptsheon/shared';
import type { PermissionSimulator } from '../application/permission-simulator.js';
import { requireOrgMember } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseBody } from './validate.js';

/**
 * The permissions simulator: what the tool policy would decide for each
 * registered tool, given an agent's permissions. Any member may ask; it
 * runs nothing and changes nothing.
 */
export function registerPermissionRoutes(app: FastifyInstance, simulator: PermissionSimulator): void {
  app.post('/api/permissions/simulate', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseBody(reply, SimulatePermissionsSchema, request.body);
    if (!parsed.ok) return reply;
    return reply.send({ decisions: simulator.simulate(context.orgId, parsed.data) });
  });
  registerRouteDoc({ method: 'post', path: '/api/permissions/simulate', summary: 'What the tool policy would allow an agent with these permissions to call, and which rule decides each tool', tags: ['permissions'], body: SimulatePermissionsSchema });
}
