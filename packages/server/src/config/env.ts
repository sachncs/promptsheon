import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_DB_BUSY_TIMEOUT_MS,
  DEFAULT_EXECUTION_HEARTBEAT_MS,
  DEFAULT_EXECUTION_LEASE_MS,
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_PROVIDER,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  type AppConfig,
} from '@promptsheon/shared';
import { VaultMasterKey } from '../security/vault-master-key.js';
import { validateMigrationLockTimeout } from './validate.js';
import { DEFAULT_SSE_MAX_CONNECTIONS, DEFAULT_SSE_MAX_CONNECTIONS_PER_PRINCIPAL } from '../sse/hub.js';

/**
 * Load .env from the cwd into process.env (no-op if missing).
 * Existing process.env values take precedence so OS-level overrides win.
 */
function loadDotEnv(): void {
  const path = join(process.cwd(), '.env');
  if (!existsSync(path)) return;
  const raw = readFileSync(path, 'utf-8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv();

/** Cost reconciliation settings, present only when an Anthropic Admin API key is configured. */
function costReconciliationFromEnv(): Pick<AppConfig, 'costReconciliation'> {
  const anthropicAdminApiKey = process.env['PROMPTSHEON_ANTHROPIC_ADMIN_KEY'];
  if (!anthropicAdminApiKey) return {};
  const anthropicApiKeyId = process.env['PROMPTSHEON_ANTHROPIC_API_KEY_ID'];
  return { costReconciliation: { anthropicAdminApiKey, ...(anthropicApiKeyId ? { anthropicApiKeyId } : {}) } };
}

function envString(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

/** The account preconditions run as (`PROMPTSHEON_PRECONDITION_USER`), when one is set; checked at startup by `resolvePreconditionUser`. */
function preconditionUserFromEnv(): { user?: string } {
  const user = envString('PROMPTSHEON_PRECONDITION_USER', '').trim();
  return user === '' ? {} : { user };
}

/**
 * Reads the integer `key` from the environment, or `fallback` when it is unset
 * or empty.
 *
 * @throws Error naming `key` when it is set to anything but a safe integer
 */
export function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${key} must be an integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${key} must be a safe integer`);
  }
  return n;
}

/**
 * The migration lock wait `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` asks for, or
 * {@link DEFAULT_MIGRATION_LOCK_TIMEOUT_MS} when it is unset. Parsed and
 * range-checked as the server checks it, so a tool that migrates a database
 * without loading the whole configuration (the replication CLI) honours the
 * same setting and refuses the same mistakes.
 *
 * @throws Error naming the variable when it is not an integer from 0 to an hour
 */
export function migrationLockTimeoutFromEnv(): number {
  const lockTimeoutMs = envInt('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS', DEFAULT_MIGRATION_LOCK_TIMEOUT_MS);
  validateMigrationLockTimeout(lockTimeoutMs);
  return lockTimeoutMs;
}

function envBool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (!raw) return fallback;
  switch (raw.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
      return true;
    case '0':
    case 'false':
    case 'no':
      return false;
    default:
      throw new Error(`${key} must be a boolean`);
  }
}

function envFloat(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) throw new Error(`${key} must be a finite number`);
  return value;
}

/**
 * Provider and model of the credential-free simulator that earlier releases
 * offered. An environment still naming them reads as unconfigured, so the
 * server starts on the defaults and onboarding asks for a real provider.
 */
const RETIRED_SIMULATOR = { provider: 'simulated', model: 'promptsheon-simulator' } as const;

/** The configured LLM provider and model, with the retired simulator read as unset. */
function llmSelectionFromEnv(): { provider: string; model: string } {
  const provider = envString('PROMPTSHEON_LLM_PROVIDER', DEFAULT_LLM_PROVIDER);
  const model = envString('PROMPTSHEON_LLM_MODEL', DEFAULT_LLM_MODEL);
  return {
    provider: provider === RETIRED_SIMULATOR.provider ? DEFAULT_LLM_PROVIDER : provider,
    model: model === RETIRED_SIMULATOR.model || provider === RETIRED_SIMULATOR.provider ? DEFAULT_LLM_MODEL : model,
  };
}

/** Spend caps applied when no `PROMPTSHEON_COST_*` override is set. */
export const DEFAULT_COST_CAPS = { perInvocationUsd: 5, orgDailyUsd: 100, capabilityDailyUsd: 50 } as const;

/**
 * Reads configuration from the environment (and `.env`, which never overrides real variables).
 * Throws on a malformed value; semantic checks live in {@link validateConfig}.
 */
export function loadConfig(): AppConfig {
  const frontendPort = envInt('PROMPTSHEON_FRONTEND_PORT', 3000);
  const llmSelection = llmSelectionFromEnv();
  return {
    server: {
      port: envInt('PROMPTSHEON_PORT', 8080),
      host: envString('PROMPTSHEON_HOST', '127.0.0.1'),
      dbPath: envString('PROMPTSHEON_DB_PATH', 'promptsheon.db'),
      casPath: envString('PROMPTSHEON_CAS_PATH', '.promptsheon'),
      frontendPath: envString('PROMPTSHEON_FRONTEND_PATH', './frontend/.next'),
      corsOrigin: envString('PROMPTSHEON_CORS_ORIGIN', `http://localhost:${frontendPort}`),
      logLevel: envString('PROMPTSHEON_LOG_LEVEL', 'info'),
      nodeEnv: envString('PROMPTSHEON_NODE_ENV', envString('NODE_ENV', 'development')),
      fipsMode: envBool('PROMPTSHEON_FIPS_MODE', false),
      evalAllowedHosts: envString('PROMPTSHEON_EVAL_ALLOWED_HOSTS', '')
        .split(',')
        .map((host) => host.trim())
        .filter((host) => host.length > 0),
      allowPrivateNetworks: envString('PROMPTSHEON_NODE_ENV', envString('NODE_ENV', 'development')) !== 'production',
      e2eSessionEnabled: envBool('PROMPTSHEON_E2E', false),
      policyFile: process.env['PROMPTSHEON_POLICY_FILE'] || undefined,
      rateLimitMax: envInt('PROMPTSHEON_RATE_LIMIT_MAX', 100),
      otelEndpoint: process.env['PROMPTSHEON_OTEL_ENDPOINT'] || undefined,
      autoEvalSampleRate: envFloat('PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE', 0),
      chaosEnabled: envBool('PROMPTSHEON_CHAOS_ENABLED', false),
      dbBusyTimeoutMs: envInt('PROMPTSHEON_DB_BUSY_TIMEOUT_MS', DEFAULT_DB_BUSY_TIMEOUT_MS),
      migrationLockTimeoutMs: migrationLockTimeoutFromEnv(),
      sseMaxConnectionsPerPrincipal: envInt('PROMPTSHEON_SSE_MAX_CONNECTIONS_PER_PRINCIPAL', DEFAULT_SSE_MAX_CONNECTIONS_PER_PRINCIPAL),
      sseMaxConnections: envInt('PROMPTSHEON_SSE_MAX_CONNECTIONS', DEFAULT_SSE_MAX_CONNECTIONS),
    },
    execution: loadExecutionTiming(),
    preconditions: {
      executables: envString('PROMPTSHEON_PRECONDITION_EXECUTABLES', '')
        .split(',')
        .map((path) => path.trim())
        .filter((path) => path.length > 0),
      ...preconditionUserFromEnv(),
    },
    llm: {
      defaultProvider: llmSelection.provider,
      defaultModel: llmSelection.model,
      apiKeyEnvVar: envString('PROMPTSHEON_LLM_API_KEY_ENV', 'OPENAI_API_KEY'),
      maxRetries: envInt('PROMPTSHEON_LLM_MAX_RETRIES', 5),
      timeoutMs: envInt('PROMPTSHEON_LLM_TIMEOUT_MS', 120000),
      allowUnpricedModels: envBool('PROMPTSHEON_ALLOW_UNPRICED_MODELS', false),
      judgeVotes: envInt('PROMPTSHEON_JUDGE_VOTES', 3),
      // ANTHROPIC_BASE_URL, OPENAI_BASE_URL and LLM_BASE_URL (custom) are each
      // read per call for their own provider only (providerBaseUrl); folding
      // them into one base sent every provider's key to whichever was set.
    },
    ...costReconciliationFromEnv(),
    costCaps: {
      perInvocationUsd: envFloat('PROMPTSHEON_COST_PER_INVOCATION_USD', DEFAULT_COST_CAPS.perInvocationUsd),
      orgDailyUsd: envFloat('PROMPTSHEON_COST_ORG_DAILY_USD', DEFAULT_COST_CAPS.orgDailyUsd),
      capabilityDailyUsd: envFloat('PROMPTSHEON_COST_CAPABILITY_DAILY_USD', DEFAULT_COST_CAPS.capabilityDailyUsd),
    },
    auth: {
      enabled: envBool('PROMPTSHEON_AUTH', false),
      jwtSecret: envString('PROMPTSHEON_JWT_SECRET', ''),
      scimBearerToken: envString('PROMPTSHEON_SCIM_TOKEN', ''),
      scimOrganizationId: process.env['PROMPTSHEON_SCIM_ORG_ID'] || undefined,
      operatorOrganizationId: process.env['PROMPTSHEON_OPERATOR_ORG_ID'] || undefined,
      svidPublicKeyPem: process.env['PROMPTSHEON_SVID_PUBLIC_KEY_PEM'] || undefined,
    },
    selfEvolve: {
      enabled: envBool('PROMPTSHEON_SELF_EVOLVE_ENABLED', false),
      defaultCooldownSec: envInt('PROMPTSHEON_SELF_EVOLVE_COOLDOWN_SEC', 900),
      maxConcurrent: envInt('PROMPTSHEON_SELF_EVOLVE_MAX_CONCURRENT', 3),
      cycleBudgetUsd: envFloat('PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD', 1),
    },
    auditReplica: loadAuditReplica(),
    ...loadMetrics(),
    ...loadExportSigning(),
  };
}

/**
 * Durable job lease timing. A heartbeat left unset renews a lease set on its
 * own at a third of it (the default pair keeps that ratio), so shortening the
 * lease alone never leaves a heartbeat too slow to keep it.
 */
function loadExecutionTiming(): NonNullable<AppConfig['execution']> {
  const leaseMs = envInt('PROMPTSHEON_EXECUTION_LEASE_MS', DEFAULT_EXECUTION_LEASE_MS);
  const defaultHeartbeatMs = leaseMs === DEFAULT_EXECUTION_LEASE_MS ? DEFAULT_EXECUTION_HEARTBEAT_MS : Math.max(1, Math.floor(leaseMs / 3));
  return { leaseMs, heartbeatMs: envInt('PROMPTSHEON_EXECUTION_HEARTBEAT_MS', defaultHeartbeatMs) };
}

/** Variable holding the vault's master key-encryption key; see {@link vaultMasterKeyFromEnv}. */
const VAULT_MASTER_KEY_VARIABLE = 'PROMPTSHEON_VAULT_MASTER_KEY';

/**
 * The vault master key from `PROMPTSHEON_VAULT_MASTER_KEY` (32 bytes as hex or
 * base64), which wraps every vault data key. Kept out of {@link loadConfig} so
 * no key material sits in the config object. Production refuses to start
 * without one, or with the development key, since a database backup would
 * then open every secret; elsewhere an unset variable yields
 * {@link VaultMasterKey.development}, whose `origin` the caller warns about.
 *
 * @throws Error naming the variable when it is malformed, or unset or the development key in production
 */
export function vaultMasterKeyFromEnv(nodeEnv: string): VaultMasterKey {
  const raw = process.env[VAULT_MASTER_KEY_VARIABLE];
  const production = nodeEnv === 'production';
  if (!raw) {
    if (production) throw new Error(`${VAULT_MASTER_KEY_VARIABLE} is required in production: it wraps every vault key`);
    return VaultMasterKey.development();
  }
  const key = VaultMasterKey.parse(raw, VAULT_MASTER_KEY_VARIABLE);
  if (production && key.isDevelopmentKey()) {
    throw new Error(`${VAULT_MASTER_KEY_VARIABLE} must not be the development key in production`);
  }
  return key;
}

/** Variable holding the master key the vault keys were wrapped under before a rotation. */
const PREVIOUS_VAULT_MASTER_KEY_VARIABLE = 'PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY';

/**
 * The master key to rotate away from, from `PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY`: a key stored
 * under it is re-wrapped under the current master key at startup. The value `development` names
 * the development key, so an install that ran without a master key can move to one. Outside
 * production the development key is always accepted, so setting a first master key just works.
 *
 * @throws Error naming the variable when it is malformed
 */
export function previousVaultMasterKeysFromEnv(nodeEnv: string): VaultMasterKey[] {
  const raw = process.env[PREVIOUS_VAULT_MASTER_KEY_VARIABLE]?.trim();
  const keys: VaultMasterKey[] = [];
  if (raw === 'development') keys.push(VaultMasterKey.development());
  else if (raw) keys.push(VaultMasterKey.parse(raw, PREVIOUS_VAULT_MASTER_KEY_VARIABLE));
  if (nodeEnv !== 'production' && !keys.some((key) => key.isDevelopmentKey())) keys.push(VaultMasterKey.development());
  return keys;
}

/** Export signing settings: only the key file's path, so no key material sits in the config object. */
function loadExportSigning(): Pick<AppConfig, 'exportSigning'> {
  const privateKeyFile = process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'];
  const retiredPublicKeysFile = process.env['PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE'];
  if (!privateKeyFile) {
    // Retired keys are served beside the current one; without it they would silently go unserved.
    if (retiredPublicKeysFile) throw new Error('PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE requires PROMPTSHEON_EXPORT_SIGNING_KEY_FILE');
    return {};
  }
  return { exportSigning: { privateKeyFile, ...(retiredPublicKeysFile ? { retiredPublicKeysFile } : {}) } };
}

function loadMetrics(): Pick<AppConfig, 'metrics'> {
  const token = process.env['PROMPTSHEON_METRICS_TOKEN'];
  return token ? { metrics: { token } } : {};
}

function loadAuditReplica(): NonNullable<AppConfig['auditReplica']> {
  const enabled = envBool('PROMPTSHEON_AUDIT_REPLICA', false);
  const ingestToken = process.env['PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN'];
  return ingestToken ? { enabled, ingestToken } : { enabled };
}
