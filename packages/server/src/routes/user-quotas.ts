import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { UserQuotaHolds, UserQuotaRepo, UserQuotaUsage } from '../repos/user-quota.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { NotFoundError, type UserQuota } from '@promptsheon/shared';
import { assertOrgScope } from '../middleware/org-context.js';
import { requireAdmin } from '../middleware/admin.js';

const OrganizationQuerySchema = z.object({ organizationId: z.string().trim().min(1).max(200) });
const CreateQuotaSchema = z.object({
  organizationId: z.string().trim().min(1).max(200),
  userId: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(120),
  dailyRuns: z.number().int().min(1).nullable().optional(),
  dailyTokens: z.number().int().min(1).nullable().optional(),
  dailyCostMicros: z.number().int().min(1).nullable().optional(),
  runCapPercent: z.number().int().min(1).max(100).optional(),
  enabled: z.boolean().optional().default(true),
});
const UpdateQuotaSchema = CreateQuotaSchema.omit({ organizationId: true, userId: true }).partial();
const QuotaParamsSchema = z.object({ id: z.string().uuid() });

/** A policy as the admin reads it: with today's settled use, and what the person's queued and running jobs hold. */
function viewOf(repo: UserQuotaRepo, quota: UserQuota): UserQuota & { usage: UserQuotaUsage; reserved: UserQuotaHolds } {
  return { ...quota, usage: repo.usage(quota.organizationId, quota.userId), reserved: repo.holds(quota.organizationId, quota.userId) };
}

/**
 * Admin CRUD for durable per-user execution quota policies, each read with
 * today's settled use and what the person's in-flight jobs hold (`reserved`).
 * `runCapPercent` (1-100, default 25) is the most of each daily limit one
 * job without its own ceiling holds, so several runs may be in flight at
 * once. Every route,
 * reads included, is for the organization's admins only: a quota caps the
 * very members who could otherwise lift or delete their own cap, and its
 * usage figures are the admin's view of each member's spend.
 */
export function registerUserQuotaRoutes(app: FastifyInstance, deps: { quotaRepo: UserQuotaRepo }): void {
  const admins = { preHandler: requireAdmin() };

  app.get('/api/admin/user-quotas', admins, async (request, reply) => {
    const parsed = parseQuery(reply, OrganizationQuerySchema, request.query);
    if (!parsed.ok) return;
    if (!assertOrgScope(request, parsed.data.organizationId, reply)) return;
    const items = deps.quotaRepo.listForOrg(parsed.data.organizationId).map((quota) => viewOf(deps.quotaRepo, quota));
    return reply.send({ items });
  });

  app.post('/api/admin/user-quotas', admins, async (request, reply) => {
    const parsed = parseBody(reply, CreateQuotaSchema, request.body);
    if (!parsed.ok) return;
    if (!assertOrgScope(request, parsed.data.organizationId, reply)) return;
    try {
      const quota = deps.quotaRepo.create(parsed.data);
      return reply.code(201).send(viewOf(deps.quotaRepo, quota));
    } catch (error) {
      if (String(error).includes('UNIQUE')) return reply.code(409).send({ error: { code: 'QUOTA_DUPLICATE', message: 'a quota already exists for this user' } });
      throw error;
    }
  });

  app.patch('/api/admin/user-quotas/:id', admins, async (request, reply) => {
    const params = parseParams(reply, QuotaParamsSchema, request.params);
    if (!params.ok) return;
    const body = parseBody(reply, UpdateQuotaSchema, request.body);
    if (!body.ok) return;
    const existing = deps.quotaRepo.findById(params.data.id);
    if (!existing) throw new NotFoundError('user quota', params.data.id);
    if (!assertOrgScope(request, existing.organizationId, reply)) return;
    const updated = deps.quotaRepo.update(params.data.id, body.data);
    if (!updated) throw new NotFoundError('user quota', params.data.id);
    return reply.send(viewOf(deps.quotaRepo, updated));
  });

  app.delete('/api/admin/user-quotas/:id', admins, async (request, reply) => {
    const params = parseParams(reply, QuotaParamsSchema, request.params);
    if (!params.ok) return;
    const existing = deps.quotaRepo.findById(params.data.id);
    if (!existing) throw new NotFoundError('user quota', params.data.id);
    if (!assertOrgScope(request, existing.organizationId, reply)) return;
    if (!deps.quotaRepo.delete(params.data.id)) throw new NotFoundError('user quota', params.data.id);
    return reply.code(204).send();
  });
}
