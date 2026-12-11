import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { InboxService } from '../application/inbox-service.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { parseParams } from './validate.js';

const DecisionParamsSchema = z.strictObject({
  id: z.string().trim().min(1).max(200),
  decision: z.enum(['resume', 'cancel']),
});

/** Roles that may decide what a paused run does next; any member may read the inbox. */
const DECIDERS = requireRole(['admin', 'editor', 'approver']);

/**
 * The organization's inbox: runs a watchdog paused, and the decision on each.
 * Another organization's run answers 404; a run no longer paused, 409.
 */
export function registerInboxRoutes(app: FastifyInstance, inbox: InboxService): void {
  app.get('/api/inbox', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    return reply.send({ items: inbox.list(context.orgId) });
  });

  app.post('/api/inbox/runs/:id/:decision', { preHandler: DECIDERS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const params = parseParams(reply, DecisionParamsSchema, request.params);
    if (!params.ok) return reply;
    return reply.send(inbox.decide(context.orgId, params.data.id, params.data.decision, context.userId));
  });
}
