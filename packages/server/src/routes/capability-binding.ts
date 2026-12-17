import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BindCapabilitySchema } from '@promptsheon/shared';
import type { CapabilityBindingService, CapabilitySyncPlan } from '../application/capability-binding-service.js';
import { actingMemberId, requireOrganizationId } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseBody, parseParams, sendNotFound } from './validate.js';

const CapabilityParamsSchema = z.object({ id: z.string().uuid() });
const RepositoryParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

/**
 * The 422 body refusing a merge or a commit that would leave a bound file its capability cannot
 * take: `message` joins each refusal's sentence, and `refusals` names each capability and path.
 */
export function capabilitySyncRefusal(plan: CapabilitySyncPlan) {
  return {
    error: {
      code: 'CAPABILITY_SYNC_FAILED',
      message: plan.refusals.map((refusal) => refusal.message).join(' '),
      refusals: plan.refusals,
    },
  } as const;
}

/**
 * Registers the routes that bind a capability to a repository file: `GET`, `PUT` and `DELETE
 * /api/capabilities/:id/repo-binding`, and `GET /api/repos/:id/capability-bindings`, which lists
 * the repository's paths that drive a capability. Binding and unbinding are audited; the access
 * matrix keeps them to approvers and admins. Every route answers 404 for another organization's
 * capability or repository.
 */
export function registerCapabilityBindingRoutes(app: FastifyInstance, service: CapabilityBindingService): void {
  app.get('/api/capabilities/:id/repo-binding', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const binding = service.bindingOf(parsedParams.data.id, organizationId);
    if (binding === undefined) return sendNotFound(reply, 'Capability', parsedParams.data.id);
    return reply.send({ binding });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/capabilities/:id/repo-binding',
    summary: "The repository file that drives the capability ({ binding: null } when it is unbound), with the last synced commit",
    tags: ['capabilities'],
  });

  app.put('/api/capabilities/:id/repo-binding', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, BindCapabilitySchema, request.body);
    if (!parsed.ok) return;
    const outcome = service.bind({ capabilityId: parsedParams.data.id, ...parsed.data }, organizationId, actingMemberId(request));
    if ('status' in outcome) return reply.code(outcome.status).send({ error: { code: outcome.code, message: outcome.message } });
    return reply.code(201).send(outcome);
  });
  registerRouteDoc({
    method: 'put',
    path: '/api/capabilities/:id/repo-binding',
    summary: 'Bind the capability to a repository file; merges that change it create the next version',
    tags: ['capabilities'],
    body: BindCapabilitySchema,
  });

  app.delete('/api/capabilities/:id/repo-binding', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!parsedParams.ok) return;
    if (!service.unbind(parsedParams.data.id, organizationId, actingMemberId(request))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability binding not found' } });
    }
    return reply.code(204).send();
  });
  registerRouteDoc({
    method: 'delete',
    path: '/api/capabilities/:id/repo-binding',
    summary: 'Unbind the capability from its repository file; its versions keep their source',
    tags: ['capabilities'],
  });

  app.get('/api/repos/:id/capability-bindings', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const paths = service.pathsOf(parsedParams.data.id, organizationId);
    if (paths === null) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    return reply.send(paths);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos/:id/capability-bindings',
    summary: "The repository's paths that drive a capability, on every branch",
    tags: ['repos'],
  });
}
