import { DEFAULT_LLM_PROVIDER, isLlmProvider, type AppConfig, type LlmCredentials, type LlmProvider } from '@promptsheon/shared';
import type { MembershipRepo } from '../repos/org.js';
import type { UserRepo } from '../repos/user.js';
import type { VaultRepo } from '../repos/vault.js';
import type { SettingsResolver } from '../settings/resolver.js';

/**
 * Provider choice submitted by onboarding or settings: provider, model, API key, Bedrock options
 * and an optional base URL.
 */
export interface LlmSettingsInput {
  provider: LlmProvider;
  model: string;
  apiKey?: string;
  bedrock?: { region: string; accessKeyId: string; secretAccessKey: string };
  baseUrl?: string;
}

/**
 * The setting holding the custom provider's base URL. It is the custom
 * provider's alone: the Anthropic and OpenAI providers never read it, so
 * their keys never go to the custom host.
 */
export const CUSTOM_BASE_URL_SETTING = 'llm.customBaseUrl';

/**
 * The setting older releases kept the custom base URL in. Its name read as
 * every provider's base, and agent models used it as one; a value found
 * there is moved to {@link CUSTOM_BASE_URL_SETTING} when it is read.
 */
export const RETIRED_BASE_URL_SETTING = 'llm.baseUrl';

/** Who the settings audit trail records for a value moved from a retired setting. */
const MIGRATION_ACTOR = 'settings-migration';

interface SecretDefinition {
  settingKey: string;
  vaultName: string;
}

/**
 * Settings that hold provider credentials, by key. They are written only
 * through {@link LlmSettingsService.save}, which keeps the key in the vault
 * and stores a reference to it.
 */
export function isLlmSecretSetting(key: string): boolean {
  return Object.hasOwn(SECRET_DEFINITIONS, key);
}

const SECRET_DEFINITIONS: Record<string, SecretDefinition> = {
  'llm.openaiApiKey': { settingKey: 'llm.openaiApiKey', vaultName: 'llm-openai-api-key' },
  'llm.anthropicApiKey': { settingKey: 'llm.anthropicApiKey', vaultName: 'llm-anthropic-api-key' },
  'llm.customApiKey': { settingKey: 'llm.customApiKey', vaultName: 'llm-custom-api-key' },
  'llm.bedrockAccessKeyId': { settingKey: 'llm.bedrockAccessKeyId', vaultName: 'llm-bedrock-access-key-id' },
  'llm.bedrockSecretAccessKey': { settingKey: 'llm.bedrockSecretAccessKey', vaultName: 'llm-bedrock-secret-access-key' },
};

/** Owns durable provider configuration and keeps credentials out of system_config. */
export class LlmSettingsService {
  constructor(
    private readonly settings: SettingsResolver,
    private readonly vault: VaultRepo,
    private readonly users: UserRepo,
    private readonly memberships: MembershipRepo,
  ) {}

  private runtimeConfig: AppConfig | undefined;

  async save(input: LlmSettingsInput, updatedBy = 'bootstrap'): Promise<void> {
    const orgId = this.platformOrganizationId();
    if (!orgId) throw new Error('an administrator organization is required before configuring an LLM');
    const actorId = this.adminUserId() ?? updatedBy;
    await this.settings.set('llm.provider', input.provider, actorId);
    await this.settings.set('llm.model', input.model, actorId);

    if (input.provider === 'openai' && input.apiKey) {
      await this.saveSecret('llm.openaiApiKey', input.apiKey, orgId, actorId);
    } else if (input.provider === 'anthropic' && input.apiKey) {
      await this.saveSecret('llm.anthropicApiKey', input.apiKey, orgId, actorId);
    } else if (input.provider === 'custom' && input.apiKey && input.baseUrl) {
      await this.saveSecret('llm.customApiKey', input.apiKey, orgId, actorId);
      await this.settings.set(CUSTOM_BASE_URL_SETTING, input.baseUrl, actorId);
    } else if (input.provider === 'bedrock' && input.bedrock) {
      await this.saveSecret('llm.bedrockAccessKeyId', input.bedrock.accessKeyId, orgId, actorId);
      await this.saveSecret('llm.bedrockSecretAccessKey', input.bedrock.secretAccessKey, orgId, actorId);
      await this.settings.set('llm.bedrockRegion', input.bedrock.region, actorId);
    }
    await this.refresh();
  }

  /**
   * The configured provider, or undefined when none is configured. A stored
   * value naming a provider the server cannot call (such as the retired
   * `simulated` provider set by an older release, or a hand-edited setting)
   * reads as unconfigured, so onboarding asks for a real provider instead of
   * every model call failing.
   */
  async provider(): Promise<LlmProvider | undefined> {
    const stored = await this.settings.get<unknown>('llm.provider');
    return isLlmProvider(stored) ? stored : undefined;
  }

  /** The configured model, or undefined when no usable provider is configured. */
  async model(): Promise<string | undefined> {
    if (!(await this.provider())) return undefined;
    const stored = await this.settings.get<unknown>('llm.model');
    return typeof stored === 'string' && stored ? stored : undefined;
  }

  /**
   * The provider model calls go to when the caller names none: the one the
   * running configuration holds (settings over environment), or
   * {@link DEFAULT_LLM_PROVIDER} before any configuration was loaded.
   */
  effectiveProvider(): LlmProvider {
    const configured = this.runtimeConfig?.llm.defaultProvider;
    return isLlmProvider(configured) ? configured : DEFAULT_LLM_PROVIDER;
  }

  /**
   * The model calls go to when the caller names none: the one the running
   * configuration holds (settings over environment), or undefined before any
   * configuration was loaded.
   */
  effectiveModel(): string | undefined {
    const configured = this.runtimeConfig?.llm.defaultModel;
    return configured ? configured : undefined;
  }

  /**
   * Re-reads the stored provider settings into the running configuration, so
   * a provider, model or base URL changed through the settings API applies
   * to the next call without a restart. A no-op before {@link hydrateConfig}.
   */
  async refresh(): Promise<void> {
    if (this.runtimeConfig) await this.hydrateConfig(this.runtimeConfig);
  }

  async hydrateConfig(config: AppConfig): Promise<void> {
    this.runtimeConfig = config;
    const provider = await this.provider();
    const model = await this.model();
    if (provider) config.llm.defaultProvider = provider;
    if (model) config.llm.defaultModel = model;
    const customBaseUrl = await this.customBaseUrl();
    if (customBaseUrl) config.llm.baseUrls = { ...config.llm.baseUrls, custom: customBaseUrl };
    config.llm.credentials = await this.readCredentials();
  }

  /**
   * The custom provider's stored base URL, or undefined when none is stored.
   * A value stored by an older release under {@link RETIRED_BASE_URL_SETTING}
   * is moved to {@link CUSTOM_BASE_URL_SETTING} first; only the custom
   * provider flow and the settings page, which named it the custom
   * provider's endpoint, ever wrote it.
   */
  async customBaseUrl(): Promise<string | undefined> {
    const stored = await this.settings.get<unknown>(CUSTOM_BASE_URL_SETTING);
    if (typeof stored === 'string' && stored) return stored;
    const retired = await this.settings.get<unknown>(RETIRED_BASE_URL_SETTING);
    if (typeof retired !== 'string' || !retired) return undefined;
    await this.settings.set(CUSTOM_BASE_URL_SETTING, retired, MIGRATION_ACTOR);
    await this.settings.delete(RETIRED_BASE_URL_SETTING, MIGRATION_ACTOR);
    return retired;
  }

  async hasCredentials(provider: string | undefined): Promise<boolean> {
    if (!provider) return false;
    if (provider === 'openai') return Boolean(await this.readSecret('llm.openaiApiKey'));
    if (provider === 'anthropic') return Boolean(await this.readSecret('llm.anthropicApiKey'));
    if (provider === 'custom') return Boolean(await this.readSecret('llm.customApiKey'));
    if (provider === 'bedrock') {
      return Boolean(await this.readSecret('llm.bedrockAccessKeyId')) && Boolean(await this.readSecret('llm.bedrockSecretAccessKey'));
    }
    return false;
  }

  private async readCredentials(): Promise<LlmCredentials> {
    const [openaiApiKey, anthropicApiKey, customApiKey, accessKeyId, secretAccessKey, region] = await Promise.all([
      this.readSecret('llm.openaiApiKey'),
      this.readSecret('llm.anthropicApiKey'),
      this.readSecret('llm.customApiKey'),
      this.readSecret('llm.bedrockAccessKeyId'),
      this.readSecret('llm.bedrockSecretAccessKey'),
      this.settings.get<string>('llm.bedrockRegion'),
    ]);
    const credentials: LlmCredentials = {};
    if (openaiApiKey) credentials.openaiApiKey = openaiApiKey;
    if (anthropicApiKey) credentials.anthropicApiKey = anthropicApiKey;
    if (customApiKey) credentials.customApiKey = customApiKey;
    if (accessKeyId && secretAccessKey && region) {
      credentials.bedrock = { region, accessKeyId, secretAccessKey };
    }
    return credentials;
  }

  private async saveSecret(settingKey: string, value: string, orgId: string, updatedBy: string): Promise<void> {
    const definition = SECRET_DEFINITIONS[settingKey];
    if (!definition) throw new Error(`unknown LLM secret setting: ${settingKey}`);
    this.vault.set(orgId, definition.vaultName, value, updatedBy);
    await this.settings.set(settingKey, `vault://${orgId}/${definition.vaultName}`, updatedBy);
  }

  private async readSecret(settingKey: string): Promise<string | null> {
    const definition = SECRET_DEFINITIONS[settingKey];
    if (!definition) return null;
    const stored = await this.settings.get<string>(settingKey);
    if (!stored) return null;
    const reference = /^vault:\/\/([^/]+)\/(.+)$/.exec(stored);
    // Only the secret this service saved is followed: its own name, in the platform
    // organization's vault. A reference naming another organization or secret would
    // decrypt that secret and send it to a model provider as this key.
    if (reference) {
      const [, orgId, name] = reference;
      if (orgId !== this.platformOrganizationId() || name !== definition.vaultName) return null;
      return this.vault.resolve(orgId, name);
    }

    // Migrate credentials written by pre-vault versions on first startup.
    const orgId = this.platformOrganizationId();
    if (!orgId) return stored;
    this.vault.set(orgId, definition.vaultName, stored, this.adminUserId() ?? MIGRATION_ACTOR);
    await this.settings.set(settingKey, `vault://${orgId}/${definition.vaultName}`, this.adminUserId() ?? MIGRATION_ACTOR);
    return stored;
  }

  /**
   * The organization that onboarded the install: the first admin's first
   * organization. Its vault holds the provider keys, and it operates the
   * platform when `PROMPTSHEON_OPERATOR_ORG_ID` names none. Undefined
   * before onboarding.
   */
  platformOrganizationId(): string | undefined {
    const admin = this.adminUserId();
    return admin ? this.memberships.findOrgsForUser(admin)[0] : undefined;
  }

  private adminUserId(): string | null {
    return this.users.list().find((user) => user.role === 'admin')?.id ?? null;
  }
}
