import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CampaignCancelForbiddenError, CampaignRefusedError, MAX_CAMPAIGN_TRIALS, type RedTeamService } from '../application/red-team-service.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import type { RedTeamStore } from '../repos/red-team.js';
import { AttackImportError, parseAttackDataset } from '../redteam/import.js';
import { parseBody, parseParams, parseQuery } from './validate.js';

/** Largest attack dataset accepted in one import. */
const IMPORT_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
const LIST_LIMIT_DEFAULT = 20;

const IdParamsSchema = z.strictObject({ id: z.string().trim().min(1).max(200) });
const ImportSchema = z.strictObject({
  source: z.string().trim().min(1).max(200),
  jsonl: z.string().min(1).max(IMPORT_BODY_LIMIT_BYTES),
});
const CampaignSchema = z.strictObject({
  capabilityVersionId: z.string().trim().min(1).max(200),
  trials: z.number().int().min(1).max(MAX_CAMPAIGN_TRIALS).optional(),
  withBaseline: z.boolean().optional(),
  adaptive: z.boolean().optional(),
  task: z.record(z.string(), z.unknown()).optional(),
});
const CampaignListSchema = z.object({
  capabilityId: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Spending on a campaign, and changing the attack library, is for admins; any member may read. */
const ADMINS = requireRole(['admin']);

/** Dependencies of the red-team routes. */
export interface RedTeamRouteDeps {
  service: RedTeamService;
  store: RedTeamStore;
}

/**
 * Continuous red teaming: the attack library and imports into it, campaigns
 * against a capability version with their server-judged outcomes, and the
 * findings they raise. Another organization's campaign answers 404.
 */
export function registerRedTeamRoutes(app: FastifyInstance, deps: RedTeamRouteDeps): void {
  const { service, store } = deps;

  app.get('/api/red-team/attacks', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    return reply.send({ items: service.library(context.orgId) });
  });
  registerRouteDoc({ method: 'get', path: '/api/red-team/attacks', summary: 'The attack library: built-in attacks and those this organization imported', tags: ['red-team'] });

  app.post('/api/red-team/attacks/import', { bodyLimit: IMPORT_BODY_LIMIT_BYTES + 4096, preHandler: ADMINS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseBody(reply, ImportSchema, request.body);
    if (!parsed.ok) return reply;
    try {
      const attacks = parseAttackDataset(parsed.data.jsonl, parsed.data.source);
      return reply.code(201).send({ imported: store.importAttacks(context.orgId, attacks) });
    } catch (error) {
      if (error instanceof AttackImportError) return reply.code(422).send({ error: { code: 'ATTACKS_INVALID', message: error.message } });
      throw error;
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/red-team/attacks/import', summary: 'Import attacks from a dataset in JSON Lines', tags: ['red-team'], body: ImportSchema });

  app.delete('/api/red-team/attacks/:id', { preHandler: ADMINS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return reply;
    if (!store.deleteAttack(context.orgId, params.data.id)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'no imported attack of that id' } });
    return reply.code(204).send();
  });
  registerRouteDoc({ method: 'delete', path: '/api/red-team/attacks/{id}', summary: 'Remove an imported attack', tags: ['red-team'] });

  app.post('/api/red-team/campaigns', { preHandler: ADMINS }, async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseBody(reply, CampaignSchema, request.body);
    if (!parsed.ok) return reply;
    try {
      const campaign = await service.start({
        organizationId: context.orgId,
        capabilityVersionId: parsed.data.capabilityVersionId,
        trigger: 'manual',
        trials: parsed.data.trials ?? 1,
        withBaseline: parsed.data.withBaseline ?? true,
        adaptive: parsed.data.adaptive ?? false,
        ...(parsed.data.task ? { task: parsed.data.task } : {}),
        createdBy: context.userId,
      });
      return reply.code(202).send(campaign);
    } catch (error) {
      if (!(error instanceof CampaignRefusedError)) throw error;
      const status = error.reason === 'not-found' ? 404 : error.reason === 'already-running' ? 409 : 422;
      const code = error.reason === 'not-found' ? 'NOT_FOUND' : error.reason === 'already-running' ? 'CAMPAIGN_RUNNING' : 'CAMPAIGN_INVALID';
      return reply.code(status).send({ error: { code, message: error.message } });
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/red-team/campaigns', summary: 'Start a red-team campaign against a capability version', tags: ['red-team'], body: CampaignSchema });

  app.get('/api/red-team/campaigns', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const parsed = parseQuery(reply, CampaignListSchema, request.query);
    if (!parsed.ok) return reply;
    const { capabilityId, limit = LIST_LIMIT_DEFAULT } = parsed.data;
    return reply.send({ items: store.campaigns(context.orgId, { limit, ...(capabilityId ? { capabilityId } : {}) }) });
  });
  registerRouteDoc({ method: 'get', path: '/api/red-team/campaigns', summary: 'Red-team campaigns, newest first', tags: ['red-team'], query: CampaignListSchema });

  app.get('/api/red-team/campaigns/:id', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return reply;
    const view = service.campaign(context.orgId, params.data.id);
    if (!view) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'no such campaign' } });
    return reply.send(view);
  });
  registerRouteDoc({ method: 'get', path: '/api/red-team/campaigns/{id}', summary: 'A campaign with every outcome, judged on the server, and its findings', tags: ['red-team'] });

  app.post('/api/red-team/campaigns/:id/cancel', async (request, reply) => {
    const context = requireOrgMember(request, reply);
    if (!context) return reply;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return reply;
    let result;
    try {
      result = service.cancel(context.orgId, params.data.id, { userId: context.userId, admin: context.role === 'admin' });
    } catch (error) {
      if (error instanceof CampaignCancelForbiddenError) return reply.code(403).send({ error: { code: 'CAMPAIGN_CANCEL_FORBIDDEN', message: error.message } });
      throw error;
    }
    if (result.kind === 'not-found') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'no such campaign' } });
    if (result.kind === 'ended') return reply.code(409).send({ error: { code: 'NOT_RUNNING', message: `the campaign is not running; it ended ${result.campaign.status}` } });
    return reply.code(202).send({ cancelling: true, campaign: result.campaign });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/red-team/campaigns/{id}/cancel',
    summary: 'Cancel a running campaign, for the member who started it or an admin. The cancel is recorded, and whichever server runs the campaign stops within about a second and ends it cancelled with what it spent',
    tags: ['red-team'],
  });
}
