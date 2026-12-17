import { z } from 'zod';
import type { IntentSpec } from './intent-spec.js';

/** Bounds on the settings one agent declares and the values given for them. */
export const INTENT_SETTING_LIMITS = {
  /** Most settings one plan declares. */
  maxSettings: 32,
  /** Longest value one setting holds. */
  maxValueChars: 2_000,
} as const;

/** Stable identifier of a setting within one plan: lower-case letters, digits and hyphens. */
export const IntentSettingKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'use lower-case letters, digits and hyphens');

/**
 * A value an agent needs at run time that is not part of any task: a cutoff,
 * a threshold, a credential. It is asked for once, when the agent is built,
 * and fixed for that capability version; changing it means building a new
 * version. A `secret` setting is kept in the vault, never stored or shown in
 * plain text. Every declared setting is required: a run of a version that
 * has no value for one is refused before any model call.
 */
export const IntentSettingSchema = z.strictObject({
  key: IntentSettingKeySchema,
  /** How the setting is named to people and to the agent, as the intent names it. */
  name: z.string().trim().min(1).max(200),
  /** Why the agent needs it, from the intent. */
  description: z.string().trim().max(2_000),
  secret: z.boolean(),
});
/** A validated {@link IntentSettingSchema} value. */
export type IntentSetting = z.infer<typeof IntentSettingSchema>;

/** The settings a plan declares: at most {@link INTENT_SETTING_LIMITS.maxSettings}, each key once. */
export const IntentSettingsSchema = z.array(IntentSettingSchema).max(INTENT_SETTING_LIMITS.maxSettings).superRefine((settings, ctx) => {
  const seen = new Set<string>();
  settings.forEach((setting, index) => {
    if (seen.has(setting.key)) ctx.addIssue({ code: 'custom', message: `duplicate setting "${setting.key}"`, path: [index, 'key'] });
    seen.add(setting.key);
  });
});

/** Values given for a build's settings, by setting key. A setting left out has no value. */
export const IntentSettingValuesSchema = z.record(
  IntentSettingKeySchema,
  z.string().trim().min(1, 'a setting value cannot be empty').max(INTENT_SETTING_LIMITS.maxValueChars),
).refine((values) => Object.keys(values).length <= INTENT_SETTING_LIMITS.maxSettings, `at most ${INTENT_SETTING_LIMITS.maxSettings} settings`);
/** A validated {@link IntentSettingValuesSchema} value. */
export type IntentSettingValues = z.infer<typeof IntentSettingValuesSchema>;

/**
 * How an intent declares a setting: a permission to read a resource named
 * "… setting" or "… configuration setting" (the Review tagger's "Go-live
 * cutoff configuration setting"). The name is what comes before that suffix.
 */
const SETTING_RESOURCE = /^(.+?)\s+(?:(?:configuration|config)\s+)?settings?$/i;
/** Names that mark a setting as a credential, to be kept in the vault. */
const SECRET_NAME = /\b(?:secrets?|passwords?|passphrases?|tokens?|credentials?|api[\s-]?keys?|private[\s-]keys?|access[\s-]keys?)\b/i;

/**
 * The settings an intent declares, in the order its permissions list them.
 * Deterministic, with no model call: a read permission on a resource named
 * "<name> setting" or "<name> configuration setting" declares the setting
 * `<name>`, with the permission's reason as its description. A name that
 * reads as a credential (a token, a password, an API key) is a secret. Two
 * permissions naming the same setting declare it once.
 */
export function settingsFromIntent(spec: Pick<IntentSpec, 'permissions'>): IntentSetting[] {
  const settings: IntentSetting[] = [];
  const keys = new Set<string>();
  for (const permission of spec.permissions) {
    if (permission.access !== 'read') continue;
    const name = SETTING_RESOURCE.exec(permission.resource.trim())?.[1]?.trim();
    if (!name) continue;
    const key = settingKeyOf(name);
    if (!key || keys.has(key)) continue;
    keys.add(key);
    settings.push({ key, name: name.slice(0, 200), description: permission.reason.slice(0, 2_000), secret: SECRET_NAME.test(name) });
    if (settings.length === INTENT_SETTING_LIMITS.maxSettings) break;
  }
  return settings;
}

/** The key of a setting named `name`: its letters and digits in lower case, joined by hyphens; empty when it has none. */
export function settingKeyOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');
}
