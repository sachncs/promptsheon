import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Agent } from '@strands-agents/sdk';
import { SnapshotNotFoundError, SnapshotStore } from '../snapshots/store.js';
import { parseBody, parseParams } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const CreateSnapshotSchema = z.object({
  agentId: z.string().min(1),
});
const SnapshotParamsSchema = z.object({ id: z.string().uuid() });

/**
 * Resolves a live agent by its `executionId:nodeId` id within an organization,
 * returning null when no such agent runs for that organization.
 */
export type LiveAgentLookup = (agentId: string, organizationId: string) => Agent | null;

const AGENT_NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Agent not found' } };

/**
 * Registers the snapshot HTTP routes on the Fastify app. Serves `POST /api/snapshots`, `GET
 * /api/snapshots`, `POST /api/snapshots/:id/restore`.
 *
 * Every route works within the caller's organization: live agents are looked up within it,
 * captured snapshots belong to it, and another organization's snapshot answers 404.
 */
export function registerSnapshotRoutes(app: FastifyInstance, deps: { store: SnapshotStore; getAgent: LiveAgentLookup }) {
  app.post('/api/snapshots', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateSnapshotSchema, request.body);
    if (!parsed.ok) return;
    const agent = deps.getAgent(parsed.data.agentId, organizationId);
    if (!agent) return reply.code(404).send(AGENT_NOT_FOUND);
    const { meta } = await deps.store.capture(agent, organizationId);
    return reply.code(201).send({ meta, snapshotPreview: 'redacted' });
  });

  app.get('/api/snapshots', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send({ snapshots: deps.store.list(organizationId) });
  });

  app.post('/api/snapshots/:id/restore', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SnapshotParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CreateSnapshotSchema, request.body);
    if (!parsed.ok) return;
    const agent = deps.getAgent(parsed.data.agentId, organizationId);
    if (!agent) return reply.code(404).send(AGENT_NOT_FOUND);
    try {
      await deps.store.restore(agent, id, organizationId);
      return reply.send({ ok: true, agentId: parsed.data.agentId, snapshotId: id });
    } catch (e) {
      if (e instanceof SnapshotNotFoundError) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Snapshot not found' } });
      }
      request.log.error({ err: e, snapshotId: id, agentId: parsed.data.agentId }, 'snapshot restore failed');
      return reply.code(500).send({ error: { code: 'RESTORE_FAILED', message: 'The snapshot could not be restored.' } });
    }
  });
}
