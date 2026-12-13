import type { AppConfig } from '@promptsheon/shared';

/**
 * Shortest value treated as a secret marker. Shorter values (a test "x", a
 * placeholder "dev") would match ordinary text and refuse legitimate tool
 * calls.
 */
export const MIN_SECRET_MARKER_LENGTH = 16;

/** Environment variables that hold model-provider credentials. */
const PROVIDER_KEY_ENV_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] as const;

/**
 * The server's own secrets, used as markers that must never leave a run.
 *
 * A tool call whose arguments contain one of these is refused before the
 * tool runs, so an agent cannot be talked into sending the server's
 * credentials to a tool that reaches outside the run. Values shorter than
 * {@link MIN_SECRET_MARKER_LENGTH} are skipped, and duplicates are removed.
 * The result is sorted so it does not depend on configuration order.
 */
export function serverSecretMarkers(config: AppConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [
    ...PROVIDER_KEY_ENV_VARS.map((name) => env[name]),
    env['PROMPTSHEON_VAULT_MASTER_KEY'],
    env[config.llm.apiKeyEnvVar],
    config.costReconciliation?.anthropicAdminApiKey,
    config.auth.jwtSecret,
    config.auth.scimBearerToken,
    config.metrics?.token,
    config.auditReplica?.ingestToken,
  ];
  const markers = new Set<string>();
  for (const value of candidates) {
    if (typeof value === 'string' && value.length >= MIN_SECRET_MARKER_LENGTH) markers.add(value);
  }
  return [...markers].sort();
}
