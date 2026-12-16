import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { TraceService } from '../application/trace-service.js';
import { parseParams, parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';

const ListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  environment: z.string().min(1).max(60).optional(),
  status: z.enum(['running', 'success', 'error']).optional(),
  nameLike: z.string().min(1).max(120).optional(),
  actorId: z.string().min(1).max(120).optional(),
  // Runs' start times are stored as UTC ISO-8601 instants and compared as text, so only that form compares correctly.
  fromTime: z.iso.datetime().optional(),
  toTime: z.iso.datetime().optional(),
  // Newest first by default; `cost` puts the most expensive runs first.
  sort: z.enum(['newest', 'cost']).optional(),
});

const RollupQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  environment: z.string().min(1).max(60).optional(),
});

const PromptRiskQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  limit: z.coerce.number().int().min(1).max(200).default(25),
});

const TraceParamsSchema = z.object({ id: z.string().uuid() });

/**
 * GET /api/traces — list trace runs for the active org, each with the capability version it ran
 *   (`capability`, null when unknown), newest first or most expensive first (`sort=cost`);
 *   `fromTime`/`toTime` (UTC ISO-8601, inclusive) keep the runs that started in that span.
 * GET /api/traces/:id — fetch one run, with its capability, and its full span tree.
 * GET /api/traces/rollup — per-day tokens + cost for the active org.
 * GET /api/traces/summary — throughput, latency, errors, cost, tokens, and model health.
 *
 * Read-only surface; the writer paths are the executor + the
 * gateway / eval-on-trace hooks. Admin role is required so a
 * reader-tier token can't fan out to neighbour orgs' history.
 */
export function registerTraceRoutes(
  app: FastifyInstance,
  deps: { service: TraceService; requireAdmin: () => (request: FastifyRequest, reply: FastifyReply) => Promise<void> },
) {
  app.get(
    '/api/traces/rollup',
    { preHandler: deps.requireAdmin() },
    async (request, reply) => {
      const orgId = organizationIdOf(request);
      if (!orgId) {
        return reply
          .code(401)
          .send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
      }
      const parsed = parseQuery(reply, RollupQuerySchema, request.query);
      if (!parsed.ok) return;
      const { days, environment } = parsed.data;
      const items = deps.service.rollup(orgId, { days, environment });
      return reply.send({ orgId, days, environment: environment ?? null, items });
    },
  );

  app.get(
    '/api/traces/summary',
    { preHandler: deps.requireAdmin() },
    async (request, reply) => {
      const orgId = organizationIdOf(request);
      if (!orgId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
      const parsed = parseQuery(reply, RollupQuerySchema, request.query);
      if (!parsed.ok) return;
      return reply.send({ orgId, days: parsed.data.days, summary: deps.service.operationalSummary(orgId, parsed.data.days) });
    },
  );

  app.get(
    '/api/traces/prompt-risk',
    { preHandler: deps.requireAdmin() },
    async (request, reply) => {
      const orgId = organizationIdOf(request);
      if (!orgId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
      const parsed = parseQuery(reply, PromptRiskQuerySchema, request.query);
      if (!parsed.ok) return;
      return reply.send({ orgId, ...parsed.data, items: deps.service.promptRisk(orgId, parsed.data.days, parsed.data.limit) });
    },
  );

  app.get(
    '/api/traces',
    { preHandler: deps.requireAdmin() },
    async (request, reply) => {
      const orgId = organizationIdOf(request);
      if (!orgId) {
        return reply
          .code(401)
          .send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
      }
      const parsed = parseQuery(reply, ListQuerySchema, request.query);
      if (!parsed.ok) return;
      const data = deps.service.list(orgId, parsed.data);
      return reply.send(data);
    },
  );

  app.get(
    '/api/traces/:id',
    { preHandler: deps.requireAdmin() },
    async (request, reply) => {
      const parsedParams = parseParams(reply, TraceParamsSchema, request.params);
      if (!parsedParams.ok) return;
      const { id } = parsedParams.data;
      const orgId = organizationIdOf(request);
      if (!orgId) {
        return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
      }
      const trace = deps.service.get(orgId, id);
      if (!trace) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'trace run not found' } });
      return reply.send(trace);
    },
  );
}
