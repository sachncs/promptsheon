/** A setting a plan declares, as the build form asks for it. */
export interface DeclaredSetting {
  key: string;
  name: string;
  secret: boolean;
}

/** A setting a build was made with, as the server shows it: set or not, and its value unless it is secret. */
export interface BuiltSetting {
  name: string;
  secret: boolean;
  set: boolean;
  value: string | null;
}

/**
 * The settings to send with a build: each declared setting the person gave a
 * value, trimmed. A setting left blank is left out, so the version is built
 * without it and its runs are refused until a new version sets it.
 */
export function settingValuesOf(declared: readonly DeclaredSetting[], typed: Readonly<Record<string, string>>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const setting of declared) {
    const value = typed[setting.key]?.trim() ?? '';
    if (value) values[setting.key] = value;
  }
  return values;
}

/** The declared settings the person left blank, by name, in declared order. */
export function blankSettings(declared: readonly DeclaredSetting[], typed: Readonly<Record<string, string>>): string[] {
  return declared.filter((setting) => !typed[setting.key]?.trim()).map((setting) => setting.name);
}

/** How a built setting reads: its value, that it is set without showing a secret, or that it has none. */
export function builtSettingText(setting: BuiltSetting): string {
  if (!setting.set) return 'Not set';
  if (setting.secret || setting.value === null) return 'Set (kept secret)';
  return setting.value;
}

/** The names of a build's settings that have no value; its runs are refused while any remain. */
export function missingSettings(settings: readonly BuiltSetting[]): string[] {
  return settings.filter((setting) => !setting.set).map((setting) => setting.name);
}

/** "A", "A and B", or "A, B and C", each quoted. */
export function quotedList(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  if (quoted.length <= 1) return quoted.join('');
  return `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1) ?? ''}`;
}
