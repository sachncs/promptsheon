import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import type { IncidentRepo } from '../repos/incident.js';
import { requireOrganizationId, requireOrgMember } from '../middleware/org-context.js';

const ProposeSchema = z.object({
  suiteId: z.string(),
  caseId: z.string().min(1).max(200),
  sourceKind: z.enum(['execution_failure', 'manual']).default('manual'),
  sourceRef: z.string().optional(),
  inputText: z.string().min(1).max(20_000),
  expectedText: z.string().min(1).max(20_000),
  severity: z.enum(['low', 'medium', 'high']).default('medium'),
  notes: z.string().max(2000).optional(),
});

const DecideSchema = z.object({
  decision: z.enum(['accept', 'reject']),
  notes: z.string().max(2000).optional(),
});

const IncidentListQuerySchema = z.object({
  suiteId: z.string().min(1).max(200).optional(),
  status: z.enum(['open', 'accepted', 'rejected']).optional(),
});
const IncidentParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

/** Collaborators injected into the incident route registration. */
export interface IncidentDeps {
  incidentRepo: IncidentRepo;
  /**
   * @deprecated Ignored: proposals and reviews are attributed to the
   * authenticated organization member. Remove from the composition root.
   */
  actorId?: () => string;
}

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'incident not found' } };

/**
 * Registers the incident HTTP routes on the Fastify app. Serves `GET /api/incidents`, `POST
 * /api/incidents/propose`, `POST /api/incidents/:id/decide`.
 *
 * Every route works within the caller's organization; proposals and reviews are attributed to
 * the authenticated member. Another organization's suite or proposal answers 404.
 */
export function registerIncidentRoutes(app: FastifyInstance, deps: IncidentDeps): void {
  app.get('/api/incidents', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, IncidentListQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send(deps.incidentRepo.listInOrg(organizationId, parsed.data));
  });

  app.post('/api/incidents/propose', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseBody(reply, ProposeSchema, request.body);
    if (!parsed.ok) return;
    const prop = deps.incidentRepo.createInOrg(member.orgId, {
      suiteId: parsed.data.suiteId,
      caseId: parsed.data.caseId,
      sourceKind: parsed.data.sourceKind,
      sourceRef: parsed.data.sourceRef ?? null,
      inputText: parsed.data.inputText,
      expectedText: parsed.data.expectedText,
      severity: parsed.data.severity,
      proposedBy: member.userId,
      ...(parsed.data.notes === undefined ? {} : { notes: parsed.data.notes }),
    });
    if (!prop) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    return reply.code(201).send(prop);
  });

  app.post('/api/incidents/:id/decide', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsedParams = parseParams(reply, IncidentParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, DecideSchema, request.body);
    if (!parsed.ok) return;
    const next = parsed.data.decision === 'accept' ? 'accepted' : 'rejected';
    const updated = deps.incidentRepo.decideInOrg(id, member.orgId, member.userId, next, parsed.data.notes ?? null);
    if (!updated) return reply.code(404).send(NOT_FOUND);
    return reply.send(updated);
  });
}
