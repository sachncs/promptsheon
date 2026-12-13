import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ManifestSchema, PaginationSchema, mergeDraftManifest } from '@promptsheon/shared';
import type { VersionRepo } from '../repos/version.js';
import type { ManifestRepo } from '../repos/manifest.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const ListQuerySchema = PaginationSchema.extend({
  capabilityId: z.string().uuid().optional(),
});

const CreateVersionSchema = z.object({
  capabilityId: z.string().uuid(),
  version: z.number().int().positive(),
  manifest: z.string().min(1),
  manifestHash: z.string().min(1),
  createdBy: z.string().optional(),
  goal: z.string().optional(),
});
const VersionParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const VersionManifestParamsSchema = z.object({ versionId: z.string().trim().min(1).max(255) });

/**
 * Registers the version HTTP routes on the Fastify app. Serves `GET /api/capability-versions`, `GET
 * /api/capability-versions/:id`, `GET /api/capability-versions/:versionId/manifest`, `POST
 * /api/capability-versions` and 1 more.
 */
export function registerVersionRoutes(
  app: FastifyInstance,
  repo: VersionRepo,
  manifestRepo: ManifestRepo,
) {
  app.get('/api/capability-versions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityId, page, pageSize } = parsed.data;
    if (capabilityId) return reply.send(repo.findByCapabilityIdInOrg(capabilityId, organizationId));
    return reply.send(repo.findManyInOrg(organizationId, { page, pageSize }));
  });

  app.get('/api/capability-versions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, VersionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const item = repo.findByIdInOrg(id, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.send(item);
  });

  app.get('/api/capability-versions/:versionId/manifest', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, VersionManifestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { versionId } = parsedParams.data;
    const row = repo.findByIdInOrg(versionId, organizationId);
    if (!row) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'version not found' } });
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.manifest);
    } catch {
      parsed = null;
    }
    return reply.send({
      id: row.id,
      hash: row.manifestHash,
      manifest: parsed,
      capabilityId: row.capabilityId,
      capabilityVersion: row.version,
      createdAt: row.createdAt,
      createdBy: row.createdBy,
      size: row.manifest.length,
      approvals: [],
    });
  });

  app.post('/api/capability-versions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateVersionSchema, request.body);
    if (!parsed.ok) return;
    let canonicalHash: string;
    let normalizedManifest: string;
    try {
      const manifest = ManifestSchema.parse(mergeDraftManifest(JSON.parse(parsed.data.manifest)));
      normalizedManifest = JSON.stringify(manifest);
      canonicalHash = manifestRepo.computeManifestHash(normalizedManifest);
    } catch {
      return reply.code(422).send({ error: { code: 'INVALID_MANIFEST', message: 'manifest must be a valid JSON object' } });
    }
    if (parsed.data.manifestHash !== canonicalHash) {
      return reply.code(422).send({ error: { code: 'MANIFEST_HASH_MISMATCH', message: 'manifestHash does not match manifest content' } });
    }
    const item = repo.createInOrg({ ...parsed.data, manifest: normalizedManifest, manifestHash: canonicalHash }, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability not found' } });

    // Register the manifest in manifest_dag so maker-checker approvals can
    // resolve the exact content-addressed version.
    try {
      manifestRepo.registerFromRaw({
        organizationId,
        capabilityId: parsed.data.capabilityId,
        version: parsed.data.version,
        manifestHash: canonicalHash,
        manifestJson: normalizedManifest,
        goal: parsed.data.goal,
        createdBy: parsed.data.createdBy,
      });
    } catch (err) {
      app.log.error({ err }, 'manifest_dag upsert failed (non-fatal)');
    }

    return reply.code(201).send(item);
  });

  app.delete('/api/capability-versions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, VersionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (repo.deleteInOrg(id, organizationId) === 'in-use') {
      return reply.code(409).send({ error: { code: 'VERSION_IN_USE', message: 'a release uses this capability version; it cannot be deleted' } });
    }
    // An id the organization does not have answers as a deleted one, so the delete is idempotent.
    return reply.code(204).send();
  });
}
