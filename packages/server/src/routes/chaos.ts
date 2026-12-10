import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ChaosConfig } from '../hardening/chaos.js';
import { parseBody } from './validate.js';

const InjectSchema = z.object({
  nodeId: z.string().min(1),
  kind: z.union([z.literal('timeout'), z.literal('crash'), z.literal('rate-limit')]),
  message: z.string().optional(),
  delayMs: z.number().int().positive().optional(),
  hitCount: z.number().int().positive().optional(),
});

const ClearSchema = z.object({ nodeId: z.string().min(1) });

/** Collaborators injected into the chaos route registration. */
export interface ChaosRouteDeps {
  chaos: ChaosConfig;
}

/**
 * Returns the organization the caller administers, or sends 401 and returns
 * undefined. 401 (not 403) avoids revealing the endpoint shape to non-admins.
 */
function adminOrganizationId(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const context = request.orgContext;
  if (context?.role === 'admin') return context.orgId;
  void reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'admin required' } });
  return undefined;
}

/**
 * Register chaos admin routes. Endpoints:
 *   POST /api/admin/chaos/inject — inject a failure
 *   POST /api/admin/chaos/clear — clear one injection
 *   GET  /api/admin/chaos/list  — list active injections
 *
 * Every endpoint requires an organization admin and acts only on that
 * organization's injections, so one tenant cannot fail another tenant's runs.
 */
export function registerChaosRoutes(app: FastifyInstance, deps: ChaosRouteDeps): void {
  app.post('/api/admin/chaos/inject', async (request, reply) => {
    const organizationId = adminOrganizationId(request, reply);
    if (!organizationId) return reply;
    const parsed = parseBody(reply, InjectSchema, request.body);
    if (!parsed.ok) return reply;
    const { nodeId, ...spec } = parsed.data;
    deps.chaos.inject(organizationId, nodeId, spec);
    return reply.code(200).send(parsed.data);
  });

  app.post('/api/admin/chaos/clear', async (request, reply) => {
    const organizationId = adminOrganizationId(request, reply);
    if (!organizationId) return reply;
    const parsed = parseBody(reply, ClearSchema, request.body);
    if (!parsed.ok) return reply;
    const removed = deps.chaos.clear(organizationId, parsed.data.nodeId);
    return reply.code(200).send({ nodeId: parsed.data.nodeId, removed });
  });

  app.get('/api/admin/chaos/list', async (request, reply) => {
    const organizationId = adminOrganizationId(request, reply);
    if (!organizationId) return reply;
    return reply.code(200).send({ injections: deps.chaos.list(organizationId) });
  });
}
