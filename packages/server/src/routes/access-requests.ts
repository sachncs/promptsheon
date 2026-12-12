import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { IntentRepo } from '../repos/intent.js';
import { requireOrgMember } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseQuery } from './validate.js';

/** Most access requests one read returns. */
const MAX_ACCESS_REQUESTS = 200;

const ListQuerySchema = z.strictObject({
  status: z.enum(['pending', 'granted', 'denied']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_ACCESS_REQUESTS).default(100),
});

/**
 * Route listing the access the organization's intent builds asked for:
 * what waits for a person's decision, and who decided the rest, on what
 * terms. Deciding stays with the intent's builds; any member may read it,
 * as they may read the builds.
 */
export function registerAccessRequestRoutes(app: FastifyInstance, intents: Pick<IntentRepo, 'accessRequestsInOrg'>): void {
  app.get('/api/access-requests', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const query = parseQuery(reply, ListQuerySchema, request.query);
    if (!query.ok) return;
    const { status, limit } = query.data;
    return reply.send({ items: intents.accessRequestsInOrg(member.orgId, { limit, ...(status ? { status } : {}) }) });
  });
  registerRouteDoc({
    method: 'get', path: '/api/access-requests', tags: ['intents'], query: ListQuerySchema,
    summary: 'Access the organization\'s intent builds asked for: pending first, then decided ones with who decided them and on what terms',
  });
}
