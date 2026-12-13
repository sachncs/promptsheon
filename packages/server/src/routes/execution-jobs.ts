import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isTerminalExecutionState } from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import { DurableExecutionService, ExecutionWorkspaceScopeError, UserQuotaExceededError } from '../application/durable-execution-service.js';
import type { WorkspaceRepo } from '../repos/workspace.js';
import { ExecutionQueueCapacityError, IdempotencyConflictError } from '../repos/execution-job.js';
import { parseBody, parseParams } from './validate.js';
import { actingMemberId, requireOrganizationId } from '../middleware/org-context.js';

const CreateJobSchema = z.strictObject({
  agentHash: z.string().regex(/^[0-9a-f]{64}$/),
  inputs: z.record(z.string(), z.unknown()).refine((value) => JSON.stringify(value).length <= 1_000_000, 'inputs exceed 1 MB'),
  idempotencyKey: z.string().trim().min(1).max(255),
  maxAttempts: z.number().int().min(1).max(10).optional(),
});
const JobParamsSchema = z.strictObject({ id: z.string().uuid() });
const WorkspaceParamsSchema = z.strictObject({ workspaceId: z.string().uuid() });
const WorkspaceJobParamsSchema = WorkspaceParamsSchema.extend(JobParamsSchema.shape);

/**
 * HTTP adapter for durable, asynchronous execution jobs. A cancel records who
 * cancelled the job on it and in the audit chain.
 */
export function registerExecutionJobRoutes(
  app: FastifyInstance,
  deps: { service: DurableExecutionService; workspaceRepo: WorkspaceRepo; auditChain: Pick<AuditChain, 'recordChange'> },
): void {
  app.post('/api/workspaces/:workspaceId/execution-jobs', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, WorkspaceParamsSchema, request.params);
    if (!params.ok || !deps.workspaceRepo.findByIdInOrg(params.data.workspaceId, organizationId)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'workspace not found' } });
    const parsed = parseBody(reply, CreateJobSchema, request.body);
    if (!parsed.ok) return;
    let job;
    try {
      job = deps.service.enqueue({ organizationId, actorId: request.userId ?? null, workspaceId: params.data.workspaceId, ...parsed.data });
    } catch (error) {
      if (error instanceof IdempotencyConflictError) return reply.code(409).send({ error: { code: 'IDEMPOTENCY_CONFLICT', message: error.message } });
      if (error instanceof ExecutionQueueCapacityError) return reply.code(429).send({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: error.message } });
      if (error instanceof UserQuotaExceededError) return reply.code(429).send({ error: { code: 'USER_QUOTA_EXCEEDED', message: error.message } });
      throw error;
    }
    return reply.code(202).send(job);
  });

  app.get('/api/execution-jobs/metrics', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send(deps.service.metrics(organizationId));
  });

  app.get('/api/workspaces/:workspaceId/execution-jobs/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseParams(reply, WorkspaceJobParamsSchema, request.params);
    if (!parsed.ok) return;
    try {
      return reply.send(deps.service.get(organizationId, parsed.data.workspaceId, parsed.data.id));
    } catch (error) {
      if (error instanceof ExecutionWorkspaceScopeError) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'execution job not found' } });
      throw error;
    }
  });

  app.get('/api/workspaces/:workspaceId/execution-jobs/:id/attempts', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseParams(reply, WorkspaceJobParamsSchema, request.params);
    if (!parsed.ok) return;
    try {
      return reply.send({ attempts: deps.service.attempts(organizationId, parsed.data.workspaceId, parsed.data.id) });
    } catch (error) {
      if (error instanceof ExecutionWorkspaceScopeError) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'execution job not found' } });
      throw error;
    }
  });

  app.post('/api/workspaces/:workspaceId/execution-jobs/:id/resume', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseParams(reply, WorkspaceJobParamsSchema, request.params);
    if (!parsed.ok) return;
    try {
      return reply.send(deps.service.resume(organizationId, parsed.data.workspaceId, parsed.data.id));
    } catch (error) {
      if (error instanceof ExecutionWorkspaceScopeError) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'execution job not found' } });
      throw error;
    }
  });

  app.post('/api/workspaces/:workspaceId/execution-jobs/:id/cancel', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseParams(reply, WorkspaceJobParamsSchema, request.params);
    if (!parsed.ok) return;
    const { workspaceId, id } = parsed.data;
    const actorId = actingMemberId(request);
    try {
      // The cancel and its audit entry commit together. A job that had already
      // ended is answered as it is, and nothing is audited for it.
      const { job } = deps.auditChain.recordChange(
        () => {
          const before = deps.service.get(organizationId, workspaceId, id);
          return { before, job: deps.service.cancel(organizationId, workspaceId, id, actorId) };
        },
        ({ before, job }) => isTerminalExecutionState(before.state) ? null : {
          userId: actorId,
          action: 'execution.cancelled',
          resource: 'execution job',
          details: JSON.stringify({ organizationId, workspaceId, from: before.state, state: job.state }),
          resourceKind: 'execution-job',
          resourceId: id,
          organizationId,
        },
      );
      return reply.send(job);
    } catch (error) {
      if (error instanceof ExecutionWorkspaceScopeError) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'execution job not found' } });
      throw error;
    }
  });
}
