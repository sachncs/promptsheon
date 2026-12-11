import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CreateScheduleSchema, PaginationSchema, type Schedule } from '@promptsheon/shared';
import { InvalidScheduleCronError, ScheduleService } from '../application/schedule-service.js';
import type { Paginated } from '../repos/base.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import { parseBody, parseParams, parseQuery } from './validate.js';

const UpdateScheduleSchema = z.object({
  cron: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  nextFireAt: z.string().optional(),
});
const ScheduleParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const ScheduleListQuerySchema = PaginationSchema.extend({ workspaceId: z.string().uuid().optional() });

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found' } };

/** Organization-scoped schedule lookups that bound every schedule route to the caller's tenant. */
export interface ScheduleOrgScope {
  findManyInOrg(organizationId: string, opts: { page: number; pageSize: number; workspaceId?: string | undefined }): Paginated<Schedule>;
  findByIdInOrg(id: string, organizationId: string): Schedule | null;
  isReleaseInWorkspaceOfOrg(releaseId: string, workspaceId: string, organizationId: string): boolean;
}

/**
 * Registers the schedule HTTP routes on the Fastify app. Serves `GET /api/schedules`, `GET
 * /api/schedules/:id`, `POST /api/schedules`, `PUT /api/schedules/:id` and 1 more.
 *
 * Every route works within the caller's organization: a schedule is owned through its
 * workspace, and one can be created only for a release of the caller's own workspace.
 * Another organization's schedule, workspace or release answers 404.
 */
export function registerScheduleRoutes(app: FastifyInstance, service: ScheduleService, scope: ScheduleOrgScope) {
  app.get('/api/schedules', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ScheduleListQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send(scope.findManyInOrg(organizationId, parsed.data));
  });

  app.get('/api/schedules/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ScheduleParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const item = scope.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!item) return reply.code(404).send(NOT_FOUND);
    return reply.send(item);
  });

  app.post('/api/schedules', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateScheduleSchema, request.body);
    if (!parsed.ok) return;
    if (!scope.isReleaseInWorkspaceOfOrg(parsed.data.releaseId, parsed.data.workspaceId, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found in workspace' } });
    }
    try {
      return reply.code(201).send(service.create(parsed.data));
    } catch (error) {
      if (error instanceof InvalidScheduleCronError) {
        return reply.code(422).send({ error: { code: 'INVALID_CRON', message: error.message } });
      }
      throw error;
    }
  });

  app.put('/api/schedules/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ScheduleParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, UpdateScheduleSchema, request.body);
    if (!parsed.ok) return;
    if (!scope.findByIdInOrg(id, organizationId)) return reply.code(404).send(NOT_FOUND);
    try {
      return reply.send(service.update(id, parsed.data));
    } catch (error) {
      if (error instanceof InvalidScheduleCronError) {
        return reply.code(422).send({ error: { code: 'INVALID_CRON', message: error.message } });
      }
      throw error;
    }
  });

  app.delete('/api/schedules/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ScheduleParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!scope.findByIdInOrg(id, organizationId)) return reply.code(404).send(NOT_FOUND);
    service.delete(id);
    return reply.code(204).send();
  });
}
