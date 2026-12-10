import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateAlertRuleSchema,
  UpdateAlertRuleSchema,
} from '@promptsheon/shared';
import type { AlertRepo } from '../repos/alert.js';
import { requireOrganizationId, requireOrgMember } from '../middleware/org-context.js';
import { parseBody, parseParams, parseQuery } from './validate.js';

const ListAlertsQuerySchema = z.object({
  status: z.string().optional(),
});
const AlertParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found' } };

/**
 * Registers the alert HTTP routes on the Fastify app. Serves `GET /api/alert-rules`, `GET
 * /api/alert-rules/:id`, `POST /api/alert-rules`, `PUT /api/alert-rules/:id` and 3 more.
 *
 * Every route works within the caller's organization; another organization's rule or alert
 * answers 404 exactly like a missing one.
 */
export function registerAlertRoutes(app: FastifyInstance, repo: AlertRepo) {
  app.get('/api/alert-rules', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send(repo.findRulesInOrg(organizationId));
  });

  app.get('/api/alert-rules/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, AlertParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const item = repo.findRuleByIdInOrg(parsedParams.data.id, organizationId);
    if (!item) return reply.code(404).send(NOT_FOUND);
    return reply.send(item);
  });

  app.post('/api/alert-rules', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateAlertRuleSchema, request.body);
    if (!parsed.ok) return;
    const { config, ...rest } = parsed.data;
    const item = repo.createRuleInOrg(organizationId, { ...rest, ...(config ? { config: JSON.stringify(config) } : {}) });
    return reply.code(201).send(item);
  });

  app.put('/api/alert-rules/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, AlertParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, UpdateAlertRuleSchema, request.body);
    if (!parsed.ok) return;
    const { config, ...rest } = parsed.data;
    const item = repo.updateRuleInOrg(parsedParams.data.id, organizationId, {
      ...rest,
      ...(config ? { config: JSON.stringify(config) } : {}),
    });
    if (!item) return reply.code(404).send(NOT_FOUND);
    return reply.send(item);
  });

  app.delete('/api/alert-rules/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, AlertParamsSchema, request.params);
    if (!parsedParams.ok) return;
    repo.deleteRuleInOrg(parsedParams.data.id, organizationId);
    return reply.code(204).send();
  });

  app.get('/api/alerts', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListAlertsQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send(repo.findAlertsInOrg(organizationId, parsed.data.status));
  });

  app.put('/api/alerts/:id/acknowledge', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsedParams = parseParams(reply, AlertParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const item = repo.acknowledgeAlertInOrg(parsedParams.data.id, member.orgId, member.userId);
    if (!item) return reply.code(404).send(NOT_FOUND);
    return reply.send(item);
  });
}
