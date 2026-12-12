import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CaseProposalDecidedError,
  CaseProposalNotFoundError,
  CaseProposalSealedError,
  type CaseProposalService,
} from '../application/case-proposal-service.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseBody, parseParams } from './validate.js';

const DatasetParamsSchema = z.object({ datasetId: z.string().trim().min(1).max(255) });
const ProposalParamsSchema = DatasetParamsSchema.extend({ proposalId: z.string().uuid() });
const DecisionSchema = z.strictObject({
  accept: z.boolean(),
  reason: z.string().trim().min(1).max(2_000),
});
const REVIEWERS = requireRole(['admin', 'editor']);

/**
 * Routes for reviewing the cases agent runs proposed for a dataset: list
 * the undecided ones, and accept or reject each once. Accepting a case
 * into a sealed dataset is for admins only.
 */
export function registerCaseProposalRoutes(app: FastifyInstance, proposals: CaseProposalService): void {
  app.get('/api/datasets/:datasetId/proposals', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, DatasetParamsSchema, request.params);
    if (!params.ok) return;
    const pending = proposals.pending(member.orgId, params.data.datasetId);
    if (!pending) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'dataset not found' } });
    return reply.send({ items: pending });
  });
  registerRouteDoc({
    method: 'get', path: '/api/datasets/{datasetId}/proposals', tags: ['datasets'], params: DatasetParamsSchema,
    summary: 'Cases agent runs proposed for the dataset that no one has accepted or rejected yet',
  });

  app.post('/api/datasets/:datasetId/proposals/:proposalId/decision', { preHandler: REVIEWERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, ProposalParamsSchema, request.params);
    if (!params.ok) return;
    const body = parseBody(reply, DecisionSchema, request.body);
    if (!body.ok) return;
    try {
      return reply.send(proposals.decide(member.orgId, params.data.datasetId, params.data.proposalId, { userId: member.userId, role: member.role }, body.data));
    } catch (error) {
      if (error instanceof CaseProposalNotFoundError) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
      if (error instanceof CaseProposalDecidedError) return reply.code(409).send({ error: { code: 'PROPOSAL_DECIDED', message: error.message } });
      if (error instanceof CaseProposalSealedError) return reply.code(403).send({ error: { code: 'DATASET_SEALED', message: error.message } });
      throw error;
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/datasets/{datasetId}/proposals/{proposalId}/decision', tags: ['datasets'], params: ProposalParamsSchema, body: DecisionSchema,
    summary: 'Accept a proposed case into the dataset, or reject it; each proposal is decided once',
  });
}
