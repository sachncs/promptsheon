import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LlmProviderSchema, OPERATOR_ONLY_ERROR_CODE } from '@promptsheon/shared';
import { allowCallerUrl, parseBody } from './validate.js';
import type { OutboundUrlPolicy } from '../security/outbound-url.js';
import type { UserRepo } from '../repos/user.js';
import type { OrgRepo, MembershipRepo } from '../repos/org.js';
import type { LlmRouter } from '../llm/router.js';
import type { ApiKeyRepo } from '../repos/api-key.js';
import type { LlmSettingsService } from '../application/llm-settings-service.js';
import type { AuditChain } from '../audit/chain.js';
import { serializeBrowserSessionCookie } from '../auth/session-cookie.js';

const CreateAdminSchema = z.object({
  adminName: z.string().min(1).max(120),
  adminEmail: z.string().email(),
  orgName: z.string().min(1).max(120),
  orgSlug: z.string().min(2).max(60).regex(/^[a-z0-9-]+$/).optional(),
});

const ValidateLlmSchema = z.object({
  provider: LlmProviderSchema,
  // For the OpenAI / Anthropic / Custom paths, apiKey is required.
  // For Bedrock, the bedrock object is required instead.
  apiKey: z.string().min(1).optional(),
  bedrock: z.object({
    region: z.string().min(1),
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
  }).optional(),
  model: z.string().min(1, 'Model name is required'),
  // baseUrl is required when provider === 'custom'; ignored otherwise.
  baseUrl: z.string().url().optional(),
}).refine(
  (data) => {
    if (data.provider === 'bedrock') return Boolean(data.bedrock);
    if (data.provider === 'custom') return Boolean(data.baseUrl) && Boolean(data.apiKey);
    return Boolean(data.apiKey);
  },
  { message: 'Custom provider needs baseUrl + apiKey; Bedrock needs bedrock object; others need apiKey' },
);

const SaveLlmSchema = z.object({
  provider: LlmProviderSchema,
  model: z.string().min(1, 'Model name is required'),
  apiKey: z.string().min(1).optional(),
  bedrock: z.object({
    region: z.string().min(1),
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
  }).optional(),
  baseUrl: z.string().url().optional(),
}).refine(
  (data) => {
    if (data.provider === 'bedrock') return Boolean(data.bedrock);
    if (data.provider === 'custom') return Boolean(data.baseUrl) && Boolean(data.apiKey);
    return Boolean(data.apiKey);
  },
  { message: 'Custom provider needs baseUrl + apiKey; Bedrock needs bedrock object; others need apiKey' },
);

function issueE2eSessionKey(
  enabled: boolean,
  apiKeyRepo: ApiKeyRepo | undefined,
  userId: string,
  organizationId: string,
): string | undefined {
  if (!enabled || !apiKeyRepo) return undefined;
  const apiKey = `pk_${randomBytes(24).toString('hex')}`;
  apiKeyRepo.create({
    userId,
    organizationId,
    name: 'e2e-browser-session',
    keyHash: createHash('sha256').update(apiKey).digest('hex'),
    keyPrefix: apiKey.slice(0, 12),
    role: 'admin',
  });
  return apiKey;
}

/**
 * Registers the bootstrap HTTP routes on the Fastify app. Serves `GET /api/bootstrap/status`, `GET
 * /api/bootstrap/admin`, `POST /api/bootstrap/admin`, `POST /api/bootstrap/validate-llm` and 1
 * more. Before the install is onboarded (its first admin was created; see
 * `UserRepo.isInstallOnboarded`) they are open, because onboarding runs with no
 * credential. Afterwards the status names no admin and no provider to an
 * anonymous caller, the first admin's identity is served only to a platform
 * operator (or in the end-to-end harness, which issues its test session
 * key there), and only a platform operator may probe or replace the
 * install-wide model provider.
 */
export function registerBootstrapRoutes(
  app: FastifyInstance,
  deps: {
    secureCookies?: boolean;
    userRepo: UserRepo;
    orgRepo: OrgRepo;
    membershipRepo: MembershipRepo;
    llmRouter: LlmRouter;
    /** Policy a caller-supplied custom provider `baseUrl` must pass. */
    outboundPolicy: OutboundUrlPolicy;
    apiKeyRepo?: ApiKeyRepo;
    llmSettings: LlmSettingsService;
    auditChain?: AuditChain;
    e2eSessionEnabled?: boolean;
    authEnabled?: boolean;
    /** Whether the caller operates the platform, the only caller who may change its model provider once onboarded. */
    platformOperator: (request: FastifyRequest) => boolean;
  },
): void {
  // Persisted and one-way (migration 128): demoting or removing every admin later must not reopen
  // onboarding to anonymous callers.
  const onboarded = (): boolean => deps.userRepo.isInstallOnboarded();
  const authEnabled = deps.authEnabled ?? true;
  /** Allows a platform operator, or anyone before onboarding or with authentication off; refuses everyone else. */
  const allowOperator = (request: FastifyRequest, reply: FastifyReply, refusal: string): boolean => {
    if (!authEnabled || !onboarded() || deps.platformOperator(request)) return true;
    void reply.code(request.principal ? 403 : 401).send({
      error: request.principal
        ? { code: OPERATOR_ONLY_ERROR_CODE, message: `Onboarding is complete; ${refusal} is for platform operators.` }
        : { code: 'UNAUTHORIZED', message: `Onboarding is complete; sign in as a platform operator for ${refusal}.` },
    });
    return false;
  };

  app.get('/api/bootstrap/status', async (request, reply) => {
    const isOnboarded = onboarded();
    const provider = await deps.llmSettings.provider().catch(() => undefined);
    const model = await deps.llmSettings.model().catch(() => undefined);
    const hasKey = await deps.llmSettings.hasCredentials(provider).catch(() => false);
    // Once onboarded, the provider is for signed-in callers and the admin's address for operators.
    const signedIn = !authEnabled || !isOnboarded || request.principal !== undefined;
    const operator = !authEnabled || !isOnboarded || deps.platformOperator(request);

    return reply.send({
      needsAdmin: !isOnboarded,
      needsLlm: !provider || !hasKey,
      provider: signedIn ? provider ?? null : null,
      model: signedIn ? model ?? null : null,
      adminEmail: operator ? deps.userRepo.list().find((u) => u.role === 'admin')?.email ?? null : null,
      authEnabled,
    });
  });

  // Re-establish the non-secret identity metadata after bootstrap. In the
  // dedicated E2E harness only, also issue a short-lived test session key so
  // separate Playwright tiers can authenticate against one shared database.
  app.get('/api/bootstrap/admin', async (request, reply) => {
    if (!(deps.e2eSessionEnabled ?? false) && !allowOperator(request, reply, "the first admin's identity")) return;
    const admin = deps.userRepo.list().find((u) => u.role === 'admin');
    if (!admin) {
      return reply.code(404).send({ error: { code: 'NO_ADMIN', message: 'No admin exists yet.' } });
    }
    const orgIds = deps.membershipRepo.findOrgsForUser(admin.id);
    const firstOrgId = orgIds[0];
    if (!firstOrgId) {
      return reply.code(404).send({ error: { code: 'NO_ORG', message: 'Admin has no organisation.' } });
    }
    const org = deps.orgRepo.findById(firstOrgId);
    if (!org) {
      return reply.code(404).send({ error: { code: 'NO_ORG', message: 'Organisation not found.' } });
    }
    const provider = await deps.llmSettings.provider().catch(() => undefined);
    const apiKey = issueE2eSessionKey(deps.e2eSessionEnabled ?? false, deps.apiKeyRepo, admin.id, org.id);
    if (apiKey) reply.header('Set-Cookie', serializeBrowserSessionCookie(apiKey, deps.secureCookies ?? false));
    return reply.send({
      user: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
      org: { id: org.id, name: org.name, slug: org.slug },
      provider: provider ?? null,
      ...(apiKey ? { apiKey } : {}),
    });
  });

  app.post('/api/bootstrap/admin', async (request, reply) => {
    const parsed = parseBody(reply, CreateAdminSchema, request.body);
    if (!parsed.ok) return;

    const slug = parsed.data.orgSlug ?? slugify(parsed.data.orgName) + '-' + randomBytes(2).toString('hex');
    const browserApiKey = deps.apiKeyRepo
      ? `pk_${randomBytes(24).toString('hex')}`
      : undefined;
    // Null once onboarded. With an audit chain the check, the organization,
    // its admin, the session key and the audit entry commit together, so a
    // refused POST leaves no half-made install and two concurrent bootstraps
    // cannot both create an admin. Creating the admin latches onboarding.
    const createAdmin = () => {
      if (onboarded()) return null;
      const org = deps.orgRepo.create({ name: parsed.data.orgName, slug });
      const user = deps.userRepo.createInOrg({
        email: parsed.data.adminEmail,
        name: parsed.data.adminName,
        role: 'admin',
      }, org.id);
      deps.membershipRepo.addOrgMember(org.id, user.id, 'admin');
      if (browserApiKey && deps.apiKeyRepo) {
        deps.apiKeyRepo.create({
          userId: user.id,
          organizationId: org.id,
          name: 'browser-session',
          keyHash: createHash('sha256').update(browserApiKey).digest('hex'),
          keyPrefix: browserApiKey.slice(0, 12),
          role: 'admin',
        });
      }
      return { org, user };
    };
    const created = deps.auditChain
      ? deps.auditChain.recordChange(createAdmin, (made) => made
        ? { userId: made.user.id, action: 'bootstrap.admin.created', resource: 'organization', details: JSON.stringify({ organizationId: made.org.id, organizationSlug: made.org.slug }), resourceKind: 'organization', resourceId: made.org.id }
        : null)
      : createAdmin();
    if (!created) {
      return reply.code(409).send({
        error: { code: 'ADMIN_EXISTS', message: 'An admin already exists; onboarding is complete.' },
      });
    }
    const { org, user } = created;

    if (browserApiKey) reply.header('Set-Cookie', serializeBrowserSessionCookie(browserApiKey, deps.secureCookies ?? false));
    return reply.code(201).send({
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
      org: { id: org.id, name: org.name, slug: org.slug },
      ...(browserApiKey ? { apiKey: browserApiKey } : {}),
    });
  });

  /** The provider settings are install-wide; replacing them after onboarding is for platform operators. */
  const allowProviderSetup = (request: FastifyRequest, reply: FastifyReply): boolean =>
    allowOperator(request, reply, 'changing the model provider');

  app.post('/api/bootstrap/validate-llm', async (request, reply) => {
    if (!allowProviderSetup(request, reply)) return;
    const parsed = parseBody(reply, ValidateLlmSchema, request.body);
    if (!parsed.ok) return;
    if (!(await allowCallerUrl(reply, parsed.data.baseUrl, deps.outboundPolicy))) return;

    // ValidateLlmSchema accepts partial data (apiKey optional, baseUrl
    // optional) and the .refine() at the bottom guarantees the
    // required-field-for-provider combination. The router wants a
    // non-undefined apiKey for the openai/anthropic/custom cases and
    // a populated bedrock for the bedrock case, so narrow the union
    // here.
    const data = parsed.data;
    let probeInput: Parameters<typeof deps.llmRouter.probe>[0];
    if (data.provider === 'bedrock') {
      if (!data.bedrock) {
        return reply.code(422).send({
          error: { code: 'VALIDATION_ERROR', message: 'Bedrock credentials are required' },
        });
      }
      probeInput = { provider: 'bedrock', model: data.model, bedrock: data.bedrock, apiKey: 'unused' };
    } else {
      if (!data.apiKey) {
        return reply.code(422).send({
          error: { code: 'VALIDATION_ERROR', message: 'An API key is required for this provider' },
        });
      }
      probeInput = {
        provider: data.provider,
        model: data.model,
        apiKey: data.apiKey,
        ...(data.baseUrl ? { baseUrl: data.baseUrl } : {}),
      };
    }

    try {
      const probe = await deps.llmRouter.probe(probeInput);
      return reply.send({ ok: true, latencyMs: probe.latencyMs, model: probe.model });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Validation failed';
      return reply.code(422).send({ error: { code: 'LLM_PROBE_FAILED', message } });
    }
  });

  app.post('/api/bootstrap/llm', async (request, reply) => {
    if (!allowProviderSetup(request, reply)) return;
    const parsed = parseBody(reply, SaveLlmSchema, request.body);
    if (!parsed.ok) return;
    if (!(await allowCallerUrl(reply, parsed.data.baseUrl, deps.outboundPolicy))) return;

    await deps.llmSettings.save(parsed.data);

    return reply.send({ ok: true });
  });
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 48);
}
