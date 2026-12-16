import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateDatasetCaseSchema,
  CreateDatasetSchema,
  PaginationSchema,
} from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import type { DatasetRepo } from '../repos/dataset.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';

const ListQuerySchema = PaginationSchema.extend({
  capabilityId: z.string().uuid().optional(),
});

const DatasetParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const DatasetCaseParamsSchema = z.object({
  datasetId: z.string().trim().min(1).max(255),
  caseId: z.string().trim().min(1).max(255),
});

/** The fields of a case an edit may change, in the order an audit entry names them. */
const CASE_FIELDS = ['inputs', 'expected', 'description'] as const;

/** Records a dataset change and its audit entry together. */
export type DatasetAudit = Pick<AuditChain, 'recordChange'>;

const SEALED_CREATE = { code: 'DATASET_SEALED', message: 'only admins may create a sealed dataset' } as const;
const SEALED_WRITE = { code: 'DATASET_SEALED', message: 'only admins may change a sealed dataset' } as const;

/**
 * Whether the caller may not change dataset `id`: a sealed dataset is the
 * held-out test agents are graded on, so only admins may add to it, remove
 * from it or delete it. An unknown dataset is left to the write itself.
 */
function sealedAgainst(repo: DatasetRepo, id: string, organizationId: string, role: string | undefined): boolean {
  return repo.findByIdInOrg(id, organizationId)?.sealed === true && role !== 'admin';
}

/**
 * Registers the dataset HTTP routes on the Fastify app. Serves `GET /api/datasets`, `GET
 * /api/datasets/:id`, `POST /api/datasets`, `DELETE /api/datasets/:id` and 4 more. Editing a case
 * is recorded in `audit` in the same transaction as the edit.
 */
export function registerDatasetRoutes(app: FastifyInstance, repo: DatasetRepo, audit: DatasetAudit) {
  app.get('/api/datasets', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityId, page, pageSize } = parsed.data;
    return reply.send(repo.findManyInOrg(organizationId, { page, pageSize, capabilityId }));
  });
  registerRouteDoc({
    method: 'get', path: '/api/datasets', tags: ['datasets'], query: ListQuerySchema,
    summary: 'A page of the organization\'s datasets, newest first, optionally of one capability: { items, total }',
  });

  app.get('/api/datasets/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, DatasetParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const item = repo.findByIdInOrg(id, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.send(item);
  });

  app.post('/api/datasets', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateDatasetSchema, request.body);
    if (!parsed.ok) return;
    if (parsed.data.sealed && request.orgContext?.role !== 'admin') return reply.code(403).send({ error: SEALED_CREATE });
    const item = repo.createInOrg(parsed.data, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    return reply.code(201).send(item);
  });

  app.delete('/api/datasets/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, DatasetParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (sealedAgainst(repo, id, organizationId, request.orgContext?.role)) return reply.code(403).send({ error: SEALED_WRITE });
    repo.deleteInOrg(id, organizationId);
    return reply.code(204).send();
  });

  app.get('/api/datasets/:id/cases', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, DatasetParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    // A sealed dataset is the held-out test: whoever builds or tunes agents must not see what grades them.
    const dataset = repo.findByIdInOrg(id, organizationId);
    if (dataset?.sealed && request.orgContext?.role !== 'admin') {
      return reply.code(403).send({ error: { code: 'DATASET_SEALED', message: 'the cases of a sealed dataset are visible to admins only' } });
    }
    const parsedQuery = parseQuery(reply, PaginationSchema, request.query);
    if (!parsedQuery.ok) return;
    const cases = repo.findCasePageInOrg(id, organizationId, parsedQuery.data);
    if (!cases) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'dataset not found' } });
    return reply.send(cases);
  });
  registerRouteDoc({
    method: 'get', path: '/api/datasets/{id}/cases', tags: ['datasets'], params: DatasetParamsSchema, query: PaginationSchema,
    summary: 'A page of a dataset\'s cases in order: { items, total }. A sealed dataset\'s cases are for admins only',
  });

  app.post('/api/datasets/:id/cases', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, DatasetParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CreateDatasetCaseSchema, request.body);
    if (!parsed.ok) return;
    if (sealedAgainst(repo, id, organizationId, request.orgContext?.role)) return reply.code(403).send({ error: SEALED_WRITE });
    const item = repo.addCaseInOrg(id, organizationId, parsed.data);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'dataset not found' } });
    return reply.code(201).send(item);
  });

  app.put('/api/datasets/:datasetId/cases/:caseId', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, DatasetCaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { datasetId, caseId } = parsedParams.data;
    const parsed = parseBody(reply, CreateDatasetCaseSchema, request.body);
    if (!parsed.ok) return;
    if (sealedAgainst(repo, datasetId, organizationId, request.orgContext?.role)) return reply.code(403).send({ error: SEALED_WRITE });
    // The entry names the fields that changed, not their values: a sealed dataset's cases are for
    // admins only, and the audit log is read more widely.
    const change = audit.recordChange(
      () => repo.updateCaseInOrg(caseId, datasetId, organizationId, parsed.data),
      (result) => {
        if (!result) return null;
        const changed = CASE_FIELDS.filter((field) => result.before[field] !== result.after[field]);
        if (changed.length === 0) return null;
        return {
          userId: request.userId ?? 'system',
          action: 'dataset.case.updated',
          resource: 'dataset',
          details: JSON.stringify({ caseId, changed }),
          resourceKind: 'dataset',
          resourceId: datasetId,
          organizationId,
        };
      },
    );
    if (!change) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'dataset case not found' } });
    return reply.send(change.after);
  });
  registerRouteDoc({
    method: 'put', path: '/api/datasets/{datasetId}/cases/{caseId}', tags: ['datasets'], params: DatasetCaseParamsSchema, body: CreateDatasetCaseSchema,
    summary: 'Replace a case\'s inputs, expected answer and description, keeping its place; audited. A sealed dataset\'s cases are changed by admins only',
  });

  app.delete('/api/datasets/:datasetId/cases/:caseId', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, DatasetCaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { datasetId, caseId } = parsedParams.data;
    if (sealedAgainst(repo, datasetId, organizationId, request.orgContext?.role)) return reply.code(403).send({ error: SEALED_WRITE });
    repo.deleteCaseInOrg(caseId, datasetId, organizationId);
    return reply.code(204).send();
  });
}
