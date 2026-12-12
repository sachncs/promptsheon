import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AutonomyGovernor } from '../application/autonomy-governor.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { AUTONOMY_LEVELS, type DecisionStore } from '../repos/decisions.js';
import { parseBody, parseQuery } from './validate.js';

/** Most autonomous actions an organization may allow per day. */
const MAX_ACTIONS_PER_DAY = 1000;
/** Most an organization may let the platform spend on its own per day. */
const MAX_SPEND_USD_PER_DAY = 1000;

const ConfigureSchema = z.strictObject({
  level: z.enum(AUTONOMY_LEVELS),
  maxActionsPerDay: z.number().int().min(0).max(MAX_ACTIONS_PER_DAY),
  maxSpendUsdPerDay: z.number().min(0).max(MAX_SPEND_USD_PER_DAY),
  /** Whether scheduled work counts toward the caps; left out keeps the current choice. */
  countScheduledWork: z.boolean().optional(),
  canaryRotationNeedsAutoPromote: z.boolean().optional(),
});
const HaltSchema = z.strictObject({ reason: z.string().trim().min(1).max(1000) });
const DecisionListSchema = z.object({
  subjectKind: z.string().trim().min(1).max(100).optional(),
  subjectId: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Changing how far the platform may act on its own is for admins; any member may read it and the decisions. */
const ADMINS = requireRole(['admin']);

/** Dependencies of the autonomy routes. */
export interface AutonomyRouteDeps {
  governor: AutonomyGovernor;
  decisions: DecisionStore;
}

/**
 * The organization's autonomy level, its daily caps and kill switch, and the
 * record of every decision made about its agents by people and by the platform.
 */
export function registerAutonomyRoutes(app: FastifyInstance, deps: AutonomyRouteDeps): void {
  const { governor, decisions } = deps;

  app.get('/api/autonomy', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    return reply.send({ ...governor.settings(context.orgId), usage: governor.usage(context.orgId) });
  });
  registerRouteDoc({ method: 'get', path: '/api/autonomy', summary: 'How far the platform may act on its own for this organization, its brakes, and what it did in the last day', tags: ['autonomy'] });

  app.put('/api/autonomy', { preHandler: ADMINS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseBody(reply, ConfigureSchema, request.body);
    if (!parsed.ok) return reply;
    return reply.send(governor.configure(context.orgId, context.userId, parsed.data));
  });
  registerRouteDoc({ method: 'put', path: '/api/autonomy', summary: 'Set the autonomy level and daily caps', tags: ['autonomy'], body: ConfigureSchema });

  app.post('/api/autonomy/halt', { preHandler: ADMINS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseBody(reply, HaltSchema, request.body);
    if (!parsed.ok) return reply;
    return reply.send(governor.setHalted(context.orgId, context.userId, true, parsed.data.reason));
  });
  registerRouteDoc({ method: 'post', path: '/api/autonomy/halt', summary: 'Kill switch: stop every action the platform takes on its own', tags: ['autonomy'], body: HaltSchema });

  app.post('/api/autonomy/resume', { preHandler: ADMINS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseBody(reply, HaltSchema, request.body);
    if (!parsed.ok) return reply;
    return reply.send(governor.setHalted(context.orgId, context.userId, false, parsed.data.reason));
  });
  registerRouteDoc({ method: 'post', path: '/api/autonomy/resume', summary: 'Release the kill switch and clear any backoff', tags: ['autonomy'], body: HaltSchema });

  app.get('/api/decisions', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseQuery(reply, DecisionListSchema, request.query);
    if (!parsed.ok) return reply;
    const { limit, subjectKind, subjectId } = parsed.data;
    return reply.send({
      items: decisions.list(context.orgId, { limit, ...(subjectKind !== undefined ? { subjectKind } : {}), ...(subjectId !== undefined ? { subjectId } : {}) }),
    });
  });
  registerRouteDoc({ method: 'get', path: '/api/decisions', summary: 'Decisions about this organization\'s agents, by people and by the platform, newest first', tags: ['autonomy'] });
}
