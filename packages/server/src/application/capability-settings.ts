import type { IntentSetting, IntentSettingValues } from '@promptsheon/shared';
import type { RunSetting } from '../agents/executor/prompt.js';
import type { CapabilityVersionSettingsRepo, StoredVersionSetting } from '../repos/capability-version-settings.js';
import type { VaultRepo } from '../repos/vault.js';

/** Vault name of the secret setting `key` of a capability version. */
export function capabilitySettingSecretName(capabilityVersionId: string, key: string): string {
  return `capability-setting/${capabilityVersionId}/${key}`;
}

/**
 * A setting of a capability version as people see it: whether it has a
 * value and, unless it is secret, what that value is.
 */
export interface VersionSettingView {
  key: string;
  name: string;
  description: string;
  secret: boolean;
  /** Whether the version was built with a value for it; a version missing one refuses to run. */
  set: boolean;
  /** The value of a setting that is set and not secret; null otherwise. */
  value: string | null;
}

/** A build gave a value for a setting its plan does not declare. */
export class UnknownSettingError extends Error {
  constructor(readonly keys: readonly string[]) {
    super(`the plan declares no setting ${keys.map((key) => `"${key}"`).join(', ')}`);
    this.name = 'UnknownSettingError';
  }
}

/**
 * A run was refused before any model call because its capability version
 * was built without a value for one or more of the settings it declares.
 * The message names each one.
 */
export class SettingsMissingError extends Error {
  /** Each setting without a value, by key and name. */
  readonly missing: ReadonlyArray<{ key: string; name: string }>;

  constructor(missing: ReadonlyArray<{ key: string; name: string }>) {
    const names = missing.map((setting) => `"${setting.name}"`).join(', ');
    const one = missing.length === 1;
    super(`this agent was built without a value for the setting${one ? '' : 's'} ${names}, so it cannot run; build a new version that sets ${one ? 'it' : 'them'}`);
    this.name = 'SettingsMissingError';
    this.missing = missing.map(({ key, name }) => ({ key, name }));
  }
}

/** Dependencies of {@link CapabilitySettingsService}. */
export interface CapabilitySettingsServiceDeps {
  settings: Pick<CapabilityVersionSettingsRepo, 'record' | 'listInOrg'>;
  vault: Pick<VaultRepo, 'set' | 'resolve' | 'list'>;
}

/**
 * The settings a capability version is built with: recorded once when it is
 * built, shown with secrets withheld, and resolved for every run of it. A
 * secret's value goes to the vault; the rest are stored with the version.
 */
export class CapabilitySettingsService {
  constructor(private readonly deps: CapabilitySettingsServiceDeps) {}

  /**
   * Record that `capabilityVersionId` was built with the `declared`
   * settings and the `values` given for them. A setting left out of
   * `values` has no value, and runs of the version are refused until a new
   * version sets it. Run it inside the transaction that creates the version.
   *
   * @throws UnknownSettingError when `values` names a setting `declared` does not.
   */
  record(organizationId: string, capabilityVersionId: string, declared: readonly IntentSetting[], values: IntentSettingValues, actorId: string): void {
    const keys = new Set(declared.map((setting) => setting.key));
    const unknown = Object.keys(values).filter((key) => !keys.has(key));
    if (unknown.length > 0) throw new UnknownSettingError(unknown);
    const stored = declared.map((setting): StoredVersionSetting => {
      const value = values[setting.key] ?? null;
      if (setting.secret && value !== null) this.deps.vault.set(organizationId, capabilitySettingSecretName(capabilityVersionId, setting.key), value, actorId);
      return { key: setting.key, name: setting.name, description: setting.description, secret: setting.secret, value: setting.secret ? null : value };
    });
    this.deps.settings.record(organizationId, capabilityVersionId, stored);
  }

  /** The settings of the organization's capability version, each marked set or not, with no secret's value. */
  view(organizationId: string, capabilityVersionId: string): VersionSettingView[] {
    const stored = this.deps.settings.listInOrg(capabilityVersionId, organizationId);
    if (stored.length === 0) return [];
    const secrets = stored.some((setting) => setting.secret) ? new Set(this.deps.vault.list(organizationId).map((secret) => secret.name)) : new Set<string>();
    return stored.map((setting) => ({
      key: setting.key,
      name: setting.name,
      description: setting.description,
      secret: setting.secret,
      set: setting.secret ? secrets.has(capabilitySettingSecretName(capabilityVersionId, setting.key)) : setting.value !== null,
      value: setting.secret ? null : setting.value,
    }));
  }

  /**
   * The settings a run of the organization's capability version carries, in
   * declared order; empty for a version built with none.
   *
   * @throws SettingsMissingError naming each setting without a value.
   */
  resolve(organizationId: string, capabilityVersionId: string): RunSetting[] {
    const stored = this.deps.settings.listInOrg(capabilityVersionId, organizationId);
    const resolved: RunSetting[] = [];
    const missing: Array<{ key: string; name: string }> = [];
    for (const setting of stored) {
      const value = setting.secret ? this.deps.vault.resolve(organizationId, capabilitySettingSecretName(capabilityVersionId, setting.key)) : setting.value;
      if (value === null || value === '') missing.push({ key: setting.key, name: setting.name });
      else resolved.push({ name: setting.name, value, secret: setting.secret });
    }
    if (missing.length > 0) throw new SettingsMissingError(missing);
    return resolved;
  }
}
