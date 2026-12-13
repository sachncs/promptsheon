import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { CommitRepo } from '../repos/commit.js';
import { SigningKeyRepo, fingerprintSpki } from '../repos/signing-key.js';
import type { RepositoryService } from '../application/repository-service.js';
import { commitInputPayload, type RepoCommit } from '@promptsheon/shared';
import { parseBody, parseParams } from './validate.js';
import { registerRouteDoc } from '../openapi.js';
import { organizationIdOf } from '../middleware/org-context.js';

const UploadKeySchema = z.object({
  organizationId: z.string(),
  label: z.string().min(1).max(120),
  publicKeyPem: z.string().min(1),
});

const SignCommitSchema = z.object({
  keyId: z.string(),
  signature: z.string().min(1),
});

const SignHelperSchema = z.object({
  commitOid: z.string().min(1).max(200),
  ref: z.string().min(1).max(200),
  approverId: z.string().min(1).max(200),
  timestamp: z.string().datetime({ offset: true }),
});

const OrganizationParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const SigningKeyParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
  keyId: z.string().trim().min(1).max(255),
});
const ListKeysQuerySchema = z.object({
  includeDeactivated: z.enum(['true', 'false']).optional(),
});
const CommitOidParamsSchema = z.object({ oid: z.string().trim().min(1).max(200) });

/** Collaborators injected into the signing route registration. */
export interface SigningDeps {
  repositoryService: RepositoryService;
  commitRepo: CommitRepo;
  signingKeyRepo: SigningKeyRepo;
  /** True when the caller may register or deactivate the organization's keys. */
  adminOnly: (request: FastifyRequest) => boolean;
}

/** Canonical payload the operator signs for a commit. */
export function signPayload(input: {
  commitOid: string;
  ref: string;
  approverId: string;
  timestamp: string;
}): Buffer {
  return Buffer.from(
    commitInputPayload({
      treeOid: '',
      parents: [],
      authorId: `${input.commitOid}\x1f${input.ref}\x1f${input.approverId}\x1f${input.timestamp}`,
      timestamp: '',
      message: 'sign:v1',
    }),
  );
}

/**
 * Strict payload used by /api/commits/:oid/verify. Operators'
 * signing tooling must reproduce exactly:
 *
 *   msg = sha256(commitOid + '\x1f' + ref + '\x1f' + approverId + '\x1f' + timestamp)
 *   sig = ed25519_sign(operator_private_key, msg)
 */
export function signedMessage(input: {
  commitOid: string;
  ref: string;
  approverId: string;
  timestamp: string;
}): Buffer {
  return createHash('sha256')
    .update(`${input.commitOid}\x1f${input.ref}\x1f${input.approverId}\x1f${input.timestamp}`)
    .digest();
}

function loadPublicKey(pem: string): KeyObject {
  return createPublicKey(pem);
}

const COMMIT_NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'commit not found' } } as const;

/** A commit resolved inside the caller's organization. */
interface ScopedCommit {
  commit: RepoCommit;
  organizationId: string;
}

/**
 * The commit `oid` with the caller's organization when the commit lives in a
 * repository of that organization; otherwise replies 404 and returns null.
 * Another organization's commit is answered exactly like an oid that does not
 * exist, before anything about it (its signature, its key) is consulted, so
 * the reply reveals neither that it exists nor whether it is signed. A caller
 * without an organization sees no commit.
 */
function commitInCallerOrg(deps: SigningDeps, request: FastifyRequest, reply: FastifyReply, oid: string): ScopedCommit | null {
  const organizationId = organizationIdOf(request);
  const commit = organizationId ? deps.commitRepo.findByOid(oid) : null;
  if (!organizationId || !commit || !deps.repositoryService.get(commit.repositoryId, organizationId)) {
    void reply.code(404).send(COMMIT_NOT_FOUND);
    return null;
  }
  return { commit, organizationId };
}

/**
 * Registers the signing HTTP routes on the Fastify app. Serves `GET /api/orgs/:id/signing-keys`,
 * `POST /api/orgs/:id/signing-keys`, `DELETE /api/orgs/:id/signing-keys/:keyId`, `POST
 * /api/commits/:oid/sign` and 2 more.
 */
export function registerSigningRoutes(app: FastifyInstance, deps: SigningDeps): void {
  app.get('/api/orgs/:id/signing-keys', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const organizationId = organizationIdOf(request);
    if (organizationId && organizationId !== id) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
    }
    const query = ListKeysQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'includeDeactivated must be true or false' } });
    }
    return reply.send(deps.signingKeyRepo.list(id, query.data.includeDeactivated === 'true'));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/orgs/:id/signing-keys',
    summary: 'List operator signing keys; deactivated keys only with includeDeactivated=true',
    tags: ['signing'],
  });

  app.post('/api/orgs/:id/signing-keys', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const organizationId = organizationIdOf(request);
    if (organizationId && organizationId !== id) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
    }
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'only an organization admin can manage signing keys' } });
    }
    const parsed = parseBody(reply, UploadKeySchema, request.body);
    if (!parsed.ok) return;
    if (parsed.data.organizationId !== id) {
      return reply.code(422).send({ error: { code: 'BAD_REQUEST', message: 'organizationId mismatch' } });
    }
    try {
      fingerprintSpki(parsed.data.publicKeyPem);
    } catch {
      return reply.code(422).send({ error: { code: 'INVALID_KEY', message: 'public key PEM unparseable' } });
    }
    const userId = request.userId ?? 'system';
    const created = deps.signingKeyRepo.create({
      organizationId: id,
      label: parsed.data.label,
      publicKeyPem: parsed.data.publicKeyPem,
      createdBy: userId,
    });
    return reply.code(201).send(created);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/orgs/:id/signing-keys',
    summary: 'Register an operator ed25519 public key (PEM/SPKI)',
    tags: ['signing'],
    body: UploadKeySchema,
  });

  app.delete('/api/orgs/:id/signing-keys/:keyId', async (request, reply) => {
    const parsedParams = parseParams(reply, SigningKeyParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id, keyId } = parsedParams.data;
    const organizationId = organizationIdOf(request);
    // Without an organization there is nothing to scope the key to, so no key is deactivated:
    // an unscoped deactivate would let such a caller retire any organization's key by id.
    if (!organizationId || organizationId !== id) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
    }
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'only an organization admin can manage signing keys' } });
    }
    const updated = deps.signingKeyRepo.deactivateInOrg(keyId, organizationId);
    if (!updated) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'signing key not found' } });
    return reply.send(updated);
  });
  registerRouteDoc({
    method: 'delete',
    path: '/api/orgs/:id/signing-keys/:keyId',
    summary: 'Deactivate a signing key (new signatures rejected; history remains valid)',
    tags: ['signing'],
  });

  app.post('/api/commits/:oid/sign', async (request, reply) => {
    const parsedParams = parseParams(reply, CommitOidParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { oid } = parsedParams.data;
    const parsed = parseBody(reply, SignCommitSchema, request.body);
    if (!parsed.ok) return;
    const scoped = commitInCallerOrg(deps, request, reply, oid);
    if (!scoped) return;
    const { commit, organizationId } = scoped;
    const key = deps.signingKeyRepo.findByIdInOrg(parsed.data.keyId, organizationId);
    if (!key || key.deactivatedAt) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'signing key not found' } });
    }
    const userId = request.userId ?? 'system';
    const timestamp = new Date().toISOString();
    const msg = signedMessage({
      commitOid: oid,
      ref: commit.ref,
      approverId: userId,
      timestamp,
    });
    let valid = false;
    try {
      const publicKey = loadPublicKey(key.publicKeyPem);
      valid = verify(null, msg, publicKey, Buffer.from(parsed.data.signature, 'base64'));
    } catch {
      valid = false;
    }
    if (!valid) {
      return reply.code(422).send({ error: { code: 'BAD_SIGNATURE', message: 'signature failed verification' } });
    }
    const updated = deps.commitRepo.attachSignature(oid, parsed.data.signature, parsed.data.keyId, timestamp);
    return reply.send(updated);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/commits/:oid/sign',
    summary: 'Attach a detached ed25519 signature to a commit',
    tags: ['signing'],
    body: SignCommitSchema,
  });

  app.get('/api/commits/:oid/verify', async (request, reply) => {
    const parsedParams = parseParams(reply, CommitOidParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { oid } = parsedParams.data;
    const scoped = commitInCallerOrg(deps, request, reply, oid);
    if (!scoped) return;
    const { commit, organizationId } = scoped;
    if (!commit.signature || !commit.signedKeyId || !commit.signedAt) {
      return reply.send({ valid: false, reason: 'unsigned' });
    }
    // Only the caller's own keys are consulted, so a commit signed with
    // another organization's key reads as signed by no active key.
    const key = deps.signingKeyRepo.findByIdInOrg(commit.signedKeyId, organizationId);
    if (!key || key.deactivatedAt) {
      return reply.send({ valid: false, reason: 'key_deactivated' });
    }
    const msg = signedMessage({
      commitOid: oid,
      ref: commit.ref,
      approverId: commit.authorId,
      timestamp: commit.signedAt,
    });
    let valid = false;
    try {
      valid = verify(null, msg, loadPublicKey(key.publicKeyPem), Buffer.from(commit.signature, 'base64'));
    } catch {
      valid = false;
    }
    return reply.send({
      valid,
      reason: valid ? null : 'bad_signature',
      signer: key.label,
      keyId: key.id,
      fingerprint: key.fingerprint,
      signedAt: commit.signedAt,
    });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/commits/:oid/verify',
    summary: 'Re-derive the signed payload and verify',
    tags: ['signing'],
  });

  app.post('/api/commits/_sign-helper', async (request, reply) => {
    const parsed = parseBody(reply, SignHelperSchema, request.body);
    if (!parsed.ok) return;
    const { commitOid, ref, approverId, timestamp } = parsed.data;
    return reply.send({
      message: signedMessage({ commitOid, ref, approverId, timestamp }).toString('base64'),
      algorithm: 'ed25519',
    });
  });
}
