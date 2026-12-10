import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ManifestSchema, mergeDraftManifest } from '@promptsheon/shared';
import type { ManifestRepo } from '../repos/manifest.js';
import { parseParams } from './validate.js';
import { NotFoundError } from '@promptsheon/shared';
import type { PromptScanRepo } from '../repos/prompt-scan.js';
import { scan } from '../security/prompt-scanner.js';
import { authoredText } from '../security/authored-text.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const ManifestHashParamsSchema = z.object({ hash: z.string().trim().min(1).max(255) });

/**
 * Registers the manifest hash HTTP routes on the Fastify app. Serves `POST /api/manifests`, `GET
 * /api/manifests/:hash`, `POST /api/manifests/validate`.
 */
export function registerManifestHashRoutes(app: FastifyInstance, deps: { manifestRepo: ManifestRepo; promptScanRepo?: PromptScanRepo }) {
  app.post('/api/manifests', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    let merged: Record<string, unknown>;
    try {
      merged = mergeDraftManifest(request.body);
    } catch {
      return reply.code(400).send({ error: { code: 'INVALID_BODY', message: 'manifest body must be a JSON object' } });
    }
    const parsed = ManifestSchema.safeParse(merged);
    if (!parsed.success) {
      return reply.code(422).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          issues: parsed.error.issues,
        },
      });
    }
    const manifest = parsed.data;
    const security = scan({ text: authoredText(manifest) });
    if (security.verdict === 'block') {
      return reply.code(422).send({
        error: {
          code: 'PROMPT_SECURITY_BLOCKED',
          message: 'manifest contains blocked security findings',
          findings: security.findings,
        },
      });
    }
    const meta = manifest.metadata as Record<string, unknown>;
    const goal = typeof meta['goal'] === 'string' ? meta['goal'] : '';
    const createdBy = typeof meta['createdBy'] === 'string' ? meta['createdBy'] : 'unknown';
    const hash = deps.manifestRepo.create(manifest, organizationId, { goal, createdBy });
    if (hash === null) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    }
    if (deps.promptScanRepo) {
      deps.promptScanRepo.record({
        organizationId,
        actorId: request.userId ?? createdBy,
        resourceKind: 'manifest',
        resourceId: hash,
        verdict: security.verdict,
        findings: security.findings,
      });
    }
    return reply.code(201).send({ hash, security });
  });

  app.get('/api/manifests/:hash', async (request, reply) => {
    const parsedParams = parseParams(reply, ManifestHashParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash } = parsedParams.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const manifest = deps.manifestRepo.findByHashInOrg(hash, organizationId);
    if (!manifest) throw new NotFoundError('manifest', hash);
    return reply.send(manifest);
  });

  /**
   * Pure-validation endpoint. Accepts a manifest body (possibly
   * incomplete — a draft from the editor), runs the same Zod
   * schema as POST /api/manifests, and returns the parsed issue
   * list. Never persists. Used by local tooling and CI validation.
   */
  app.post('/api/manifests/validate', async (request, reply) => {
    let merged: Record<string, unknown>;
    try {
      merged = mergeDraftManifest(request.body);
    } catch {
      return reply.code(400).send({
        valid: false,
        issues: [{ path: [], message: 'manifest body must be a JSON object' }],
      });
    }
    const parsed = ManifestSchema.safeParse(merged);
    if (!parsed.success) {
      return reply.code(200).send({
        valid: false,
        issues: parsed.error.issues.map((i) => ({
          path: i.path,
          message: i.message,
          code: i.code,
        })),
      });
    }
    const security = scan({ text: authoredText(parsed.data) });
    if (security.verdict === 'block') {
      return reply.code(200).send({
        valid: false,
        issues: security.findings
          .filter((finding) => finding.severity === 'block')
          .map((finding) => ({ path: [], message: finding.message, code: finding.rule })),
        security,
      });
    }
    return reply.code(200).send({ valid: true, issues: [], security });
  });
}
