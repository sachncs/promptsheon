import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { UserAnalyticsRepo } from '../repos/user-analytics.js';
import type { SqliteCostLedger } from '../repos/cost-ledger.js';
import { parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';

const UserAnalyticsDaysQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

const OrgAnalyticsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  limit: z.coerce.number().int().min(1).max(200).default(25),
});

/** The cost ledger keeps a week of calls, so the report looks back at most that far. */
const PromptCacheQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(7).default(1),
});

const DAY_MS = 24 * 60 * 60 * 1000;

const UserAnalyticsPathSchema = z.object({
  userId: z.string().min(1).max(120),
});

/**
 * GET  /api/analytics/users/:userId?days= — per-user daily usage.
 * GET  /api/analytics/leaderboard?days=&limit= — top consumers
 *   in the active org (admin-gated downstream).
 * GET  /api/analytics/org-totals?days= — org-wide totals
 *   (tokens, cost, runs, active days).
 * GET  /api/analytics/prompt-cache?days= — prompt-cache hit rate of each
 *   capability in the active org over the last 1-7 days.
 */
export function registerAnalyticsRoutes(
  app: FastifyInstance,
  deps: { repo: UserAnalyticsRepo; promptCache: Pick<SqliteCostLedger, 'cacheUsage'> },
) {
  app.get('/api/analytics/users/:userId', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsedPath = UserAnalyticsPathSchema.safeParse(request.params);
    if (!parsedPath.success) {
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Path validation failed' } });
    }
    const parsed = parseQuery(reply, UserAnalyticsDaysQuerySchema, request.query);
    if (!parsed.ok) return;
    const { userId } = parsedPath.data;
    const { days } = parsed.data;
    const perDay = deps.repo.perDay(userId, organizationId, days);
    return reply.send({ userId, days, perDay });
  });

  app.get('/api/analytics/leaderboard', async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) {
      return reply
        .code(401)
        .send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsed = parseQuery(reply, OrgAnalyticsQuerySchema, request.query);
    if (!parsed.ok) return;
    const items = deps.repo.leaderboardByOrg(orgId, parsed.data);
    return reply.send({ orgId, ...parsed.data, items });
  });

  app.get('/api/analytics/org-totals', async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) {
      return reply
        .code(401)
        .send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsed = parseQuery(reply, OrgAnalyticsQuerySchema, request.query);
    if (!parsed.ok) return;
    const totals = deps.repo.orgTotals(orgId, parsed.data.days);
    return reply.send({ orgId, ...parsed.data, totals });
  });

  app.get('/api/analytics/prompt-cache', async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) {
      return reply
        .code(401)
        .send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsed = parseQuery(reply, PromptCacheQuerySchema, request.query);
    if (!parsed.ok) return;
    const capabilities = deps.promptCache.cacheUsage(orgId, parsed.data.days * DAY_MS);
    return reply.send({ orgId, days: parsed.data.days, capabilities });
  });
}
