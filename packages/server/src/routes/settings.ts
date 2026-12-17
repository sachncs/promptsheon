import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LlmProviderSchema } from '@promptsheon/shared';
import type { SettingsResolver } from '../settings/resolver.js';
import { allowCallerUrl, parseBody, parseParams } from './validate.js';
import { operatorOnlyError } from '../middleware/admin.js';
import type { OutboundUrlPolicy } from '../security/outbound-url.js';
import { CUSTOM_BASE_URL_SETTING, RETIRED_BASE_URL_SETTING, isLlmSecretSetting } from '../application/llm-settings-service.js';

const SetSettingSchema = z.object({
  value: z.unknown(),
});
const SettingParamsSchema = z.object({ key: z.string().trim().min(1).max(255) });

/**
 * Settings whose value the server acts on and so must have a known shape.
 * The LLM provider decides which client every model call is built with, so
 * only a provider the server can call is accepted.
 */
const TYPED_SETTING_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  'llm.provider': LlmProviderSchema,
  'llm.model': z.string().trim().min(1).max(120),
  [CUSTOM_BASE_URL_SETTING]: z.string().url(),
};

/**
 * Settings that were renamed, by old key. A write to an old key is refused
 * with the new key's name rather than stored where nothing reads it.
 */
const RENAMED_SETTINGS: Readonly<Record<string, string>> = {
  [RETIRED_BASE_URL_SETTING]: CUSTOM_BASE_URL_SETTING,
};

/** Prefix of the settings the running provider configuration is read from. */
const LLM_SETTING_PREFIX = 'llm.';

/** Collaborators of {@link registerSettingsRoutes}. */
export interface SettingsRouteOptions {
  /**
   * Whether the caller operates the platform. Settings apply to every
   * organization, so only an operator reads or changes them.
   */
  platformOperator: (request: FastifyRequest) => boolean;
  /** Policy `llm.customBaseUrl` must pass; without it the value is only checked to be a URL. */
  outboundPolicy?: OutboundUrlPolicy;
  /** Called after an `llm.*` setting is saved, so the running provider configuration follows it. */
  onLlmSettingChanged?: () => Promise<void>;
}

/**
 * Registers the settings HTTP routes on the Fastify app. Serves `GET
 * /api/settings`, `GET /api/settings/:key`, `PUT /api/settings/:key`.
 * Settings are install-wide, so every route is for platform operators
 * (403 `OPERATOR_ONLY` otherwise). Only saved values are served, never the
 * server's environment, which holds its secrets, and never a provider key's
 * vault reference: those settings are left out of the list and read as
 * missing. Writing a provider key is refused with 422 `SECRET_SETTING`: they are saved through `POST
 * /api/bootstrap/llm`, which keeps them in the vault. Saving an `llm.*`
 * setting takes effect on the next model call; `llm.customBaseUrl`, which
 * receives the custom provider's key, must pass the outbound URL policy. A
 * write to the retired `llm.baseUrl` is refused with 422 `SETTING_RENAMED`.
 */
export function registerSettingsRoutes(app: FastifyInstance, resolver: SettingsResolver, options: SettingsRouteOptions) {
  const operatorOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!options.platformOperator(request)) return reply.code(403).send(operatorOnlyError('Settings'));
  };

  app.get('/api/settings', { preHandler: operatorOnly }, async (_request, reply) => {
    // A provider key's setting holds only where the vault keeps it; GET /api/provider/status says whether one is stored.
    return reply.send((await resolver.list()).filter((setting) => !isLlmSecretSetting(setting.key)));
  });

  app.get('/api/settings/:key', { preHandler: operatorOnly }, async (request, reply) => {
    const parsedParams = parseParams(reply, SettingParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { key } = parsedParams.data;
    const value = isLlmSecretSetting(key) ? undefined : resolver.stored(key);
    if (value === undefined) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Setting not found' } });
    return reply.send({ key, value });
  });

  app.put('/api/settings/:key', { preHandler: operatorOnly }, async (request, reply) => {
    const parsedParams = parseParams(reply, SettingParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { key } = parsedParams.data;
    const renamed = RENAMED_SETTINGS[key];
    if (renamed !== undefined) {
      return reply.code(422).send({ error: { code: 'SETTING_RENAMED', message: `${key} is now ${renamed}` } });
    }
    if (isLlmSecretSetting(key)) {
      return reply.code(422).send({ error: { code: 'SECRET_SETTING', message: `${key} is a provider key; save it through POST /api/bootstrap/llm, which keeps it in the vault` } });
    }
    const valueSchema = TYPED_SETTING_SCHEMAS[key];
    const parsed = parseBody(reply, valueSchema ? z.object({ value: valueSchema }) : SetSettingSchema, request.body);
    if (!parsed.ok) return;
    if (key === CUSTOM_BASE_URL_SETTING && options.outboundPolicy) {
      const url = z.string().parse(parsed.data.value);
      if (!(await allowCallerUrl(reply, url, options.outboundPolicy))) return;
    }
    await resolver.set(key, parsed.data.value);
    if (key.startsWith(LLM_SETTING_PREFIX)) await options.onLlmSettingChanged?.();
    return reply.send({ key, value: parsed.data.value });
  });
}
