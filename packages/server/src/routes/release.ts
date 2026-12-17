import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateReleaseSchema,
  PaginationSchema,
  CanaryRuleSchema,
  type Release,
  type ReleasePromotionChecks,
} from '@promptsheon/shared';
import type { ReleaseRepo } from '../repos/release.js';
import type { ReleaseOverlayRepo } from '../repos/release-overlay.js';
import { ManifestRepo, computeManifestHashFromJson } from '../repos/manifest.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { AuditChain } from '../audit/chain.js';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import {
  InvalidReleaseTransitionError,
  ReleaseApprovalRequiredError,
  ReleaseNotFoundError,
  ReleasePromotionConflictError,
  ReleaseService,
} from '../application/release-service.js';
import type { CanaryRollbackService } from '../application/canary-rollback-service.js';
import { ReleaseEvaluationMisconfiguredError, type ReleaseEvaluationStart } from '../application/release-evaluation-runner.js';
import type { SigningKeyRepo } from '../repos/signing-key.js';
import { releaseManifestHash, releaseSigningPayload, signedReleaseMessage } from '../application/release-signing.js';
import { registerFallbackRouteDoc, registerRouteDoc } from '../openapi.js';
import { actingMemberId, organizationIdOf, requireOrganizationId, requireRole } from '../middleware/org-context.js';
import { sendEvalRunError } from './eval-run-errors.js';

export { approvalGate } from '../application/release-service.js';

const ListQuerySchema = PaginationSchema.extend({
  capabilityId: z.string().uuid().optional(),
  status: z.string().optional(),
  workspaceId: z.string().uuid().optional(),
});

/**
 * The release's creator is always the authenticated caller, the maker the
 * approval gate keeps from approving it. A body naming a creator is rejected
 * rather than ignored, so a client that still sends one learns it no longer
 * counts instead of believing it chose the maker.
 */
const CreateBodySchema = CreateReleaseSchema.extend({
  capabilityVersionId: z.string().uuid().nullable(),
  manifest: z.string().min(1),
  createdBy: z.never({ error: 'createdBy is the authenticated caller and may not be supplied' }).optional(),
});

const CanaryBodySchema = z.object({
  percent: z.number().int().min(0).max(100),
});

/**
 * A manual rollback names, optionally, the release to bring back (default: the one
 * {@link ReleaseRepo.findPreviousActiveInOrg} finds) and why it is rolled back. The reason is
 * stored on the release transitions and in the audit entry; it stays optional so API clients
 * written before it existed keep working, and the console always asks for one.
 */
const RollbackBodySchema = z.object({
  toReleaseId: z.string().uuid().optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});

/** The release a rollback would bring back, as the rollback-target route answers it. */
interface RollbackTargetSummary {
  id: string;
  capabilityVersion: number;
  environment: string;
  status: string;
}

/** What a rollback of one release would bring back, or why it could not run. */
type RollbackTarget =
  | { ok: true; target: Release }
  | { ok: false; status: 400 | 404 | 409; code: 'NO_PREVIOUS_RELEASE' | 'INVALID_ROLLBACK' | 'INVALID_ROLLBACK_TARGET'; message: string };

const TransitionSchema = z.object({
  to: z.enum(['draft', 'review', 'approved', 'canary', 'active', 'rolled_back']),
  reason: z.string().max(500).optional(),
});
const SignReleaseSchema = z.object({
  keyId: z.string().trim().min(1).max(255),
  signature: z.string().min(1),
  signedAt: z.string().datetime({ offset: true }),
});

/** A signing time is the exact string later posted to the sign route, so it is kept verbatim. */
const SigningPayloadQuerySchema = z.object({
  signedAt: z.string().datetime({ offset: true }).optional(),
});

const OverlaySchema = z.object({
  patch: z.record(z.string(), z.unknown()),
});

const EnvironmentQuerySchema = z.object({
  environment: z.string().min(1).max(60).default('prod'),
});

const ReleaseParamsSchema = z.object({ id: z.string().uuid() });

/** The refusal for a traffic change to a release that is not canary or active, at the time of the write. */
const INVALID_CANARY_STATE = { error: { code: 'INVALID_CANARY_STATE', message: 'only canary or active releases can receive traffic' } } as const;

function actorOf(request: FastifyRequest): string {
  // Auth-disabled local development uses a synthetic principal. Transition
  // rows still require a real users.id, so use the seeded system actor for
  // persistence while preserving the principal for authorization.
  return request.userId === 'development' ? 'api' : request.userId ?? 'api';
}

/**
 * The release a rollback of `current` brings back: `toReleaseId` when given, else the newest
 * earlier version of the same capability and environment that was rolled back. The rollback
 * route and its preview both read it here, so the console names the release the rollback
 * will actually bring back.
 */
function rollbackTargetOf(repo: ReleaseRepo, current: Release, organizationId: string, toReleaseId?: string): RollbackTarget {
  const target = toReleaseId
    ? repo.findByIdInOrg(toReleaseId, organizationId)
    : repo.findPreviousActiveInOrg(current.capabilityId, current.environment, current.capabilityVersion, organizationId);
  if (!target) return { ok: false, status: 404, code: 'NO_PREVIOUS_RELEASE', message: 'No previous active release found for rollback' };
  if (target.id === current.id) return { ok: false, status: 400, code: 'INVALID_ROLLBACK', message: 'Cannot rollback to the current release' };
  if (target.capabilityId !== current.capabilityId || target.environment !== current.environment) {
    return { ok: false, status: 409, code: 'INVALID_ROLLBACK_TARGET', message: 'Rollback target must belong to the same capability and environment' };
  }
  return { ok: true, target };
}

/** Starts an evaluation of a release by executing its own manifest; satisfied by `ReleaseEvaluationRunner`. */
export interface ReleaseEvaluationStarter {
  start(releaseId: string, organizationId: string, startedBy?: string): Promise<ReleaseEvaluationStart>;
}

/** Roles that may spend on evaluating a release. */
const EVALUATORS = requireRole(['admin', 'editor']);

export function registerReleaseRoutes(
  app: FastifyInstance,
  repo: ReleaseRepo,
  deps: {
    manifestRepo: ManifestRepo;
    auditChain: AuditChain;
    overlayRepo: ReleaseOverlayRepo;
    releaseService: ReleaseService;
    signingKeyRepo: SigningKeyRepo;
    canaryRollbackService?: CanaryRollbackService;
    releaseEvaluations?: ReleaseEvaluationStarter;
  },
) {
  registerFallbackRouteDoc('post', '/api/releases/:id/sign');
  registerFallbackRouteDoc('post', '/api/releases/:id/auto-rollback');

  app.get('/api/releases', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityId, status, workspaceId, page, pageSize } = parsed.data;
    if (capabilityId) return reply.send(repo.findByCapabilityIdInOrg(capabilityId, organizationId));
    return reply.send(repo.findManyInOrg(organizationId, { page, pageSize, status, workspaceId }));
  });

  app.get('/api/releases/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const item = repo.findByIdInOrg(id, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.send(item);
  });

  app.get('/api/releases/:id/transitions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!repo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
    return reply.send(repo.listTransitions(id));
  });

  app.get('/api/releases/:id/promotion-checks', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const release = repo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!release) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    const checks: ReleasePromotionChecks = {
      releaseId: release.id,
      status: release.status,
      ...deps.releaseService.promotionChecks(release.id, organizationId),
    };
    return reply.send(checks);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/releases/:id/promotion-checks',
    summary: 'The promotion gates of a release as the server judges them now: counted approvals, a passing evaluation, a valid operator signature, and blockedBy, the refusal a move to approved, canary or active would give (null when every gate is met)',
    tags: ['releases'],
    params: ReleaseParamsSchema,
  });

  app.get('/api/releases/:id/signing-payload', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsedQuery = parseQuery(reply, SigningPayloadQuerySchema, request.query);
    if (!parsedQuery.ok) return;
    const release = repo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!release) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    return reply.send(releaseSigningPayload(release, parsedQuery.data.signedAt ?? new Date().toISOString()));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/releases/:id/signing-payload',
    summary: 'What an operator signs for the release at signedAt (default: now): the U+001F-joined message, its SHA-256 digest (the bytes an Ed25519 key signs) and the manifest hash. Post the signature to /api/releases/:id/sign with the same signedAt',
    tags: ['releases'],
    params: ReleaseParamsSchema,
    query: SigningPayloadQuerySchema,
  });

  app.post('/api/releases', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateBodySchema, request.body);
    if (!parsed.ok) return;
    let manifestHash: string;
    try {
      manifestHash = computeManifestHashFromJson(parsed.data.manifest);
    } catch {
      return reply.code(422).send({ error: { code: 'INVALID_MANIFEST', message: 'release manifest must be a valid JSON object' } });
    }
    // The release, its manifest, its first transition and the audit entry commit together,
    // so a refused POST leaves no unaudited draft behind its retry.
    const creator = actorOf(request);
    const item = deps.auditChain.recordChange(
      () => {
        const created = repo.createInOrg({ ...parsed.data, createdBy: creator }, organizationId);
        if (!created) return null;
        // Register the release manifest under its content-addressed identity so
        // maker-checker approvals, activation, and signing use the same hash.
        try {
          deps.manifestRepo.registerFromRaw({
            organizationId,
            capabilityId: parsed.data.capabilityId,
            version: parsed.data.capabilityVersion,
            manifestHash,
            manifestJson: parsed.data.manifest,
            createdBy: creator,
          });
        } catch (err) {
          app.log.error({ err }, 'release manifest_dag upsert failed (non-fatal)');
        }
        repo.appendTransition({
          id: randomUUID(),
          releaseId: created.id,
          fromStatus: null,
          toStatus: 'draft',
          actorId: creator,
          reason: 'release created',
          createdAt: new Date().toISOString(),
        });
        return created;
      },
      (created) => created
        ? { userId: creator, action: 'release.create', resource: 'release', details: JSON.stringify({ releaseId: created.id, capabilityId: created.capabilityId, environment: created.environment }), resourceKind: 'release', resourceId: created.id, organizationId }
        : null,
    );
    if (!item) {
      const message = parsed.data.capabilityVersionId === null
        ? 'capability not found'
        : `capability not found, or capabilityVersionId is not its version ${parsed.data.capabilityVersion}`;
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message } });
    }
    return reply.code(201).send(item);
  });

  app.post('/api/releases/:id/transition', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, TransitionSchema, request.body);
    if (!parsed.ok) return;
    const existing = repo.findByIdInOrg(id, organizationId);
    if (!existing) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    try {
      const item = deps.releaseService.transition({
        releaseId: id,
        organizationId,
        actorId: actorOf(request),
        to: parsed.data.to,
        reason: parsed.data.reason,
      });
      return reply.send(item);
    } catch (error) {
      if (error instanceof ReleaseNotFoundError) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
      }
      if (error instanceof InvalidReleaseTransitionError) {
        return reply.code(422).send({ error: { code: 'INVALID_TRANSITION', message: error.message } });
      }
      if (error instanceof ReleaseApprovalRequiredError) {
        return reply.code(409).send({ error: { code: 'APPROVAL_REQUIRED', message: error.message } });
      }
      if (error instanceof ReleasePromotionConflictError) {
        return reply.code(409).send({ error: { code: 'PROMOTION_CONFLICT', message: error.message } });
      }
      throw error;
    }
  });

  app.post('/api/releases/:id/sign', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, SignReleaseSchema, request.body);
    if (!parsed.ok) return;
    const release = repo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!release) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    const key = deps.signingKeyRepo.findByIdInOrg(parsed.data.keyId, organizationId);
    if (!key || key.deactivatedAt) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'signing key not found' } });
    const message = signedReleaseMessage({ releaseId: release.id, manifestHash: releaseManifestHash(release.manifest), timestamp: parsed.data.signedAt });
    let valid = false;
    try {
      valid = verify(null, message, createPublicKey(key.publicKeyPem), Buffer.from(parsed.data.signature, 'base64'));
    } catch {
      valid = false;
    }
    if (!valid) return reply.code(422).send({ error: { code: 'BAD_SIGNATURE', message: 'signature failed verification' } });
    // The signature and its audit entry commit together, so a refused POST leaves no unaudited signed release.
    const updated = deps.auditChain.recordChange(
      () => repo.attachSignatureInOrg({
        releaseId: release.id,
        organizationId,
        signature: parsed.data.signature,
        signedKeyId: key.id,
        signedAt: parsed.data.signedAt,
      }),
      (signed) => signed
        ? { userId: actorOf(request), action: 'release.sign', resource: 'release', details: JSON.stringify({ releaseId: release.id, keyId: key.id, signedAt: parsed.data.signedAt }), resourceKind: 'release', resourceId: release.id, organizationId }
        : null,
    );
    if (!updated) return reply.code(409).send({ error: { code: 'SIGNATURE_CONFLICT', message: 'release signature could not be persisted' } });
    return reply.send(updated);
  });

  app.put('/api/releases/:id/overlay', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, OverlaySchema, request.body);
    if (!parsed.ok) return;
    if (!repo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
    const parsedQuery = parseQuery(reply, EnvironmentQuerySchema, request.query);
    if (!parsedQuery.ok) return;
    const { environment: env } = parsedQuery.data;
    // The overlay and its audit entry commit together; the entry names the keys the patch sets, not their values.
    const overlay = deps.auditChain.recordChange(
      () => deps.overlayRepo.upsert(id, env, parsed.data.patch),
      (saved) => ({ userId: actorOf(request), action: 'release.overlay_update', resource: 'release_overlay', details: JSON.stringify({ releaseId: id, environment: env, keys: Object.keys(parsed.data.patch).sort() }), resourceKind: 'release_overlay', resourceId: `${saved.releaseId}:${saved.environment}`, organizationId }),
    );
    return reply.send({ id: overlay.releaseId, environment: overlay.environment, patch: overlay.patch });
  });

  app.get('/api/releases/:id/overlay', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!repo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
    const parsedQuery = parseQuery(reply, EnvironmentQuerySchema, request.query);
    if (!parsedQuery.ok) return;
    const { environment: env } = parsedQuery.data;
    return reply.send({ id, environment: env, patch: deps.overlayRepo.get(id, env)?.patch ?? {} });
  });

  app.put('/api/releases/:id/canary-rule', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CanaryRuleSchema, request.body);
    if (!parsed.ok) return;
    if (!repo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
    // The rule replaces the stored one whole: a window, segment or live sample rate left out is cleared.
    const rule = {
      percent: parsed.data.percent,
      windowSeconds: parsed.data.windowSeconds ?? null,
      segmentExpr: parsed.data.segmentExpr ?? null,
      liveSampleRate: parsed.data.liveSampleRate ?? null,
    };
    // The write re-checks the state inside its transaction, so a release that stopped serving is refused here too.
    const updated = deps.auditChain.recordChange(
      () => repo.updateCanaryRuleInOrg(id, organizationId, rule),
      (release) => release
        ? { userId: actorOf(request), action: 'release.canary_rule', resource: 'release', details: JSON.stringify({ releaseId: id, rule }), resourceKind: 'release', resourceId: id, organizationId }
        : null,
    );
    if (!updated) return reply.code(409).send(INVALID_CANARY_STATE);
    return reply.send(updated);
  });

  app.put('/api/releases/:id/canary', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CanaryBodySchema, request.body);
    if (!parsed.ok) return;
    if (!repo.findByIdInOrg(id, organizationId)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    // As for the canary rule, the transactional write is the state check, so a race answers 409 rather than a null body.
    const updated = deps.auditChain.recordChange(
      () => repo.updateCanaryPercentInOrg(id, organizationId, parsed.data.percent),
      (release) => release
        ? { userId: actorOf(request), action: 'release.canary', resource: 'release', details: JSON.stringify({ releaseId: id, canaryPercent: parsed.data.percent }), resourceKind: 'release', resourceId: id, organizationId }
        : null,
    );
    if (!updated) return reply.code(409).send(INVALID_CANARY_STATE);
    return reply.send(updated);
  });

  app.get('/api/releases/:id/rollback-target', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const current = repo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!current) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    const found = rollbackTargetOf(repo, current, organizationId);
    const target: RollbackTargetSummary | null = found.ok
      ? { id: found.target.id, capabilityVersion: found.target.capabilityVersion, environment: found.target.environment, status: found.target.status }
      : null;
    return reply.send({ releaseId: current.id, target });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/releases/:id/rollback-target',
    summary: 'The release a rollback of this one would bring back when no toReleaseId is given (the newest earlier rolled-back version of the same capability and environment), or target null when there is none',
    tags: ['releases'],
    params: ReleaseParamsSchema,
  });

  app.post('/api/releases/:id/rollback', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const current = repo.findByIdInOrg(id, organizationId);
    if (!current) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });

    const parsed = parseBody(reply, RollbackBodySchema, request.body ?? {});
    if (!parsed.ok) return;
    const found = rollbackTargetOf(repo, current, organizationId, parsed.data.toReleaseId);
    if (!found.ok) return reply.code(found.status).send({ error: { code: found.code, message: found.message } });
    const { target } = found;
    const { reason } = parsed.data;

    // The rollback and its audit entry commit together, so a refused POST rolled nothing back and its retry finds the release live.
    const result = deps.auditChain.recordChange(
      () => repo.rollbackAtomicallyInOrg(current.id, target.id, organizationId, {
        actorId: actorOf(request),
        reason: reason ?? `manual rollback to ${target.id}`,
      }),
      (rolledBack) => rolledBack
        ? { userId: actorOf(request), action: 'release.rollback', resource: 'release', details: JSON.stringify({ from: current.id, to: target.id, environment: current.environment, ...(reason ? { reason } : {}) }), resourceKind: 'release', resourceId: current.id, organizationId }
        : null,
    );
    if (!result) {
      return reply.code(500).send({ error: { code: 'ROLLBACK_FAILED', message: 'Atomic rollback failed' } });
    }
    return reply.send(result);
  });

  /**
   * Evaluates the release by executing its own manifest on every case of
   * every dataset of its capability, the only kind of run that can promote
   * it. The cases run in the background; the run of each dataset is recorded
   * at once and answered, and can be read and cancelled under /api/eval-runs.
   */
  app.post('/api/releases/:id/evaluate', { preHandler: EVALUATORS }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!deps.releaseEvaluations) return reply.code(503).send({ error: { code: 'UNAVAILABLE', message: 'release evaluation is not configured' } });
    if (!repo.findByIdInOrg(id, organizationId)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    let started: ReleaseEvaluationStart;
    try {
      started = await deps.releaseEvaluations.start(id, organizationId, actingMemberId(request));
    } catch (error) {
      if (error instanceof ReleaseEvaluationMisconfiguredError) {
        return reply.code(422).send({ error: { code: 'EVALUATION_MISCONFIGURED', message: error.message } });
      }
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (started.kind === 'already_running') {
      return reply.code(409).send({ error: { code: 'EVALUATION_RUNNING', message: 'this release is already being evaluated' } });
    }
    if (started.kind === 'already_ended') {
      const ended = started.runs.map((run) => `run ${run.id} on dataset ${run.datasetId} ${run.status}`).join('; ');
      return reply.code(409).send({ error: {
        code: 'EVALUATION_ENDED',
        message: `another request continued this release's evaluation, and it has already ended (${ended}); evaluate again to start a new one`,
      } });
    }
    const log = request.log;
    const { freshStartReason } = started;
    if (freshStartReason !== undefined) {
      log.warn({ releaseId: id, freshStartReason }, 'release evaluation started afresh: its interrupted evaluation could not be continued');
    }
    void started.done.then(
      (outcome) => log.info({ releaseId: id, outcome: outcome.kind }, 'release evaluation finished'),
      (error: unknown) => log.error({ releaseId: id, err: error }, 'release evaluation failed'),
    );
    return reply.code(202).send({ releaseId: id, status: 'started', runs: started.runs, ...(freshStartReason !== undefined ? { freshStartReason } : {}) });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/releases/:id/evaluate',
    summary: 'Evaluate the release by executing its own manifest on every case of its capability\'s datasets, in the background; answers 202 with the run recorded for each dataset. An evaluation a server stop cut short is continued, over its datasets\' current cases it had not scored; when it cannot be, freshStartReason says why it started afresh. 409 EVALUATION_RUNNING while one runs; 409 EVALUATION_ENDED when another request continued the cut-short evaluation first and it has already ended',
    tags: ['releases'],
    params: ReleaseParamsSchema,
  });

  app.post('/api/releases/:id/auto-rollback', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    // Another organization's release answers exactly as an unknown one, as on every other release route.
    if (!repo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
    if (!deps.canaryRollbackService) return reply.code(503).send({ error: { code: 'UNAVAILABLE', message: 'automatic rollback is not configured' } });
    return reply.send(deps.canaryRollbackService.assess(id, organizationId, actorOf(request)));
  });

  app.get('/api/releases/:id/canary-live', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!repo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
    const live = deps.canaryRollbackService?.liveComparison(id, organizationId) ?? null;
    if (!live) return reply.code(503).send({ error: { code: 'UNAVAILABLE', message: 'live-traffic scoring is not configured' } });
    return reply.send(live);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/releases/:id/canary-live',
    summary: 'The canary\'s live-traffic comparison as the rollback monitor reads it: its sampled live runs and its stable release\'s runs for requests in its segment, scored with the release\'s scorers, within its window; the sample rate; and the decision (regressed, healthy, continue or insufficient-baseline)',
    tags: ['releases'],
    params: ReleaseParamsSchema,
  });
}
