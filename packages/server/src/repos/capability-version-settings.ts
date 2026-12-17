import type Database from 'better-sqlite3';
import { z } from 'zod';

/**
 * One setting a capability version was built with, as stored. A secret
 * setting's value lives in the vault, so `value` is always null for one.
 */
export interface StoredVersionSetting {
  key: string;
  name: string;
  description: string;
  secret: boolean;
  /** The value of a setting that is not secret; null when none was given, and for every secret one. */
  value: string | null;
}

const SettingRowSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  secret: z.union([z.literal(0), z.literal(1)]),
  value: z.string().nullable(),
});

/**
 * The settings each capability version was built with (migration 136). They
 * are written once, when the version is built, and never changed: a new
 * value means a new version.
 */
export class CapabilityVersionSettingsRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Record the settings `capabilityVersionId` was built with, in the order
   * given. Run it inside the transaction that creates the version.
   *
   * @throws Error when a secret setting carries a value: secrets belong in the vault.
   */
  record(organizationId: string, capabilityVersionId: string, settings: readonly StoredVersionSetting[]): void {
    const insert = this.db.prepare(`INSERT INTO capability_version_settings
      (capability_version_id, organization_id, key, position, name, description, secret, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    settings.forEach((setting, position) => {
      if (setting.secret && setting.value !== null) throw new Error(`secret setting ${setting.key} must be kept in the vault, not stored`);
      insert.run(capabilityVersionId, organizationId, setting.key, position, setting.name, setting.description, setting.secret ? 1 : 0, setting.value);
    });
  }

  /** The settings the organization's capability version was built with, in declared order; empty when it has none or is not the organization's. */
  listInOrg(capabilityVersionId: string, organizationId: string): StoredVersionSetting[] {
    return this.db.prepare(`SELECT key, name, description, secret, value FROM capability_version_settings
      WHERE capability_version_id = ? AND organization_id = ? ORDER BY position`)
      .all(capabilityVersionId, organizationId)
      .map((raw) => {
        const row = SettingRowSchema.parse(raw);
        return { key: row.key, name: row.name, description: row.description, secret: row.secret === 1, value: row.value };
      });
  }
}
