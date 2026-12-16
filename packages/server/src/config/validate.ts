import type { AppConfig } from '@promptsheon/shared';
import { ExecutableAllowList } from '../preconditions/executables.js';

const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);
/** Shortest accepted shared secret, matching the JWT secret floor. */
const MIN_SECRET_LENGTH = 32;
const NODE_ENVIRONMENTS = new Set(['development', 'test', 'production']);
/** Most judge calls one verdict may cost; beyond this, agreement barely moves and spend keeps growing. */
const MAX_JUDGE_VOTES = 9;

/** Longest accepted database busy timeout: the wait blocks the whole process, so a minute is already an outage. */
const MAX_DB_BUSY_TIMEOUT_MS = 60_000;
/** Longest migration lock wait: an hour. A lock held longer is not another server migrating. */
const MAX_MIGRATION_LOCK_TIMEOUT_MS = 3_600_000;
/** Shortest accepted job lease: below a second, a busy event loop alone would let another worker take a live job. */
const MIN_EXECUTION_LEASE_MS = 1_000;
/**
 * Longest accepted job lease: a dead worker's job waits this long to be taken,
 * and the worker refuses a lease longer than a run's time limit (fifty minutes).
 */
const MAX_EXECUTION_LEASE_MS = 600_000;

/** Hosts that are this machine; a credential sent to them never crosses the network. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Checks a migration lock wait (`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS`): an
 * integer from 0 to an hour. Shared by the server configuration and every
 * command-line tool that migrates a database.
 *
 * @throws Error naming the variable when the wait is out of range
 */
export function validateMigrationLockTimeout(lockTimeoutMs: number): void {
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 0 || lockTimeoutMs > MAX_MIGRATION_LOCK_TIMEOUT_MS) {
    throw new Error(`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS must be an integer from 0 to ${MAX_MIGRATION_LOCK_TIMEOUT_MS}`);
  }
}

/** Highest TCP port number. */
const MAX_PORT = 65_535;

/**
 * Checks a listening port read from `variable`: an integer from 1 to 65535.
 * Shared by the server configuration and the command-line tools that listen.
 *
 * @throws Error naming `variable` when the port is out of range
 */
export function validatePort(variable: string, port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    throw new Error(`${variable} must be between 1 and ${MAX_PORT}`);
  }
}

/**
 * Checks an operator-configured endpoint and returns it parsed. It must be an
 * http(s) URL with no embedded username or password, since a URL is logged
 * and echoed in errors. An endpoint the server sends a credential to (a
 * provider key, an ingest token) must use https in production unless it is
 * on this host, so the credential never crosses the network in cleartext.
 * Throws naming `variable`, never echoing the URL.
 */
export function validateEndpointUrl(variable: string, raw: string, options: { production: boolean; carriesCredential: boolean }): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${variable} must be a valid HTTP(S) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${variable} must be a valid HTTP(S) URL`);
  if (url.username || url.password) throw new Error(`${variable} must not embed a username or password; supply credentials separately`);
  if (options.production && options.carriesCredential && url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`${variable} must use https in production: it receives a credential and is not on this host`);
  }
  return url;
}

/** Provider endpoint variables the router and the provider SDKs read directly from the environment. */
const PROVIDER_BASE_URL_VARIABLES = ['LLM_BASE_URL', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'] as const;

/**
 * Checks every provider endpoint variable set in `env` by its own name: each
 * receives a provider key, so each is held to {@link validateEndpointUrl}'s
 * rule for credential-bearing endpoints.
 */
export function validateProviderEnvironment(env: Readonly<Record<string, string | undefined>>, production: boolean): void {
  for (const variable of PROVIDER_BASE_URL_VARIABLES) {
    const value = env[variable];
    if (value) validateEndpointUrl(variable, value, { production, carriesCredential: true });
  }
}

function validateOrigin(value: string): void {
  if (!value.trim()) return;

  let origin: URL;
  try {
    origin = new URL(value);
  } catch {
    throw new Error('PROMPTSHEON_CORS_ORIGIN must be a valid HTTP(S) origin');
  }

  if (
    !['http:', 'https:'].includes(origin.protocol)
    || origin.username
    || origin.password
    || origin.pathname !== '/'
    || origin.search
    || origin.hash
  ) {
    throw new Error('PROMPTSHEON_CORS_ORIGIN must be a valid HTTP(S) origin');
  }
}

/**
 * Rejects configuration that is unsafe or inconsistent, such as missing production secrets,
 * non-positive spend caps or a production audit replica without an ingest token. Throws with the name of the offending variable.
 */
export function validateConfig(config: AppConfig): void {
  const isProduction = config.server.nodeEnv === 'production';

  for (const [name, value] of Object.entries({
    PROMPTSHEON_HOST: config.server.host,
    PROMPTSHEON_DB_PATH: config.server.dbPath,
    PROMPTSHEON_CAS_PATH: config.server.casPath,
    PROMPTSHEON_FRONTEND_PATH: config.server.frontendPath,
    PROMPTSHEON_LLM_PROVIDER: config.llm.defaultProvider,
    PROMPTSHEON_LLM_MODEL: config.llm.defaultModel,
    PROMPTSHEON_LLM_API_KEY_ENV: config.llm.apiKeyEnvVar,
  })) {
    if (!value.trim()) throw new Error(`${name} must not be empty`);
  }

  if (isProduction && !config.auth.enabled) {
    throw new Error('PROMPTSHEON_AUTH must be enabled in production');
  }
  // With authentication on, a SCIM token provisions admins, so SCIM never runs on a fallback
  // token guessable from the source tree, in any environment.
  if (config.auth.enabled && config.auth.scimOrganizationId && !config.auth.scimBearerToken) {
    throw new Error('PROMPTSHEON_SCIM_TOKEN is required when PROMPTSHEON_SCIM_ORG_ID is set and auth is enabled');
  }
  // The token alone authorizes provisioning admins, so it must be as hard to guess as the JWT secret.
  if (config.auth.scimBearerToken && config.auth.scimBearerToken.length < MIN_SECRET_LENGTH) {
    throw new Error(`PROMPTSHEON_SCIM_TOKEN must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (isProduction && config.auth.scimBearerToken && !config.auth.scimOrganizationId) {
    throw new Error('PROMPTSHEON_SCIM_ORG_ID is required when SCIM is configured in production');
  }
  if (isProduction && config.server.e2eSessionEnabled) {
    throw new Error('PROMPTSHEON_E2E must be disabled in production');
  }
  if (isProduction && config.server.allowPrivateNetworks) {
    throw new Error('PROMPTSHEON_ALLOW_PRIVATE_NETWORKS must be disabled in production');
  }
  if (isProduction && config.server.chaosEnabled) {
    throw new Error('PROMPTSHEON_CHAOS_ENABLED must be disabled in production');
  }
  if (config.auth.enabled && config.auth.jwtSecret.length < MIN_SECRET_LENGTH) {
    throw new Error('PROMPTSHEON_JWT_SECRET must be at least 32 characters when auth is enabled');
  }
  if (isProduction && (!config.server.corsOrigin.trim() || config.server.corsOrigin.trim() === '*')) {
    throw new Error('PROMPTSHEON_CORS_ORIGIN must be an explicit origin in production');
  }
  if (!NODE_ENVIRONMENTS.has(config.server.nodeEnv)) {
    throw new Error('PROMPTSHEON_NODE_ENV must be one of development, test, or production');
  }
  if (!LOG_LEVELS.has(config.server.logLevel)) {
    throw new Error('PROMPTSHEON_LOG_LEVEL must be a valid structured log level');
  }
  validateOrigin(config.server.corsOrigin);
  for (const [provider, baseUrl] of Object.entries(config.llm.baseUrls ?? {})) {
    if (baseUrl !== undefined) validateEndpointUrl(`llm.baseUrls.${provider}`, baseUrl, { production: isProduction, carriesCredential: true });
  }
  if (config.server.otelEndpoint !== undefined) {
    // Telemetry is redacted before export and the exporter sends no credential.
    validateEndpointUrl('PROMPTSHEON_OTEL_ENDPOINT', config.server.otelEndpoint, { production: isProduction, carriesCredential: false });
  }
  validatePort('PROMPTSHEON_PORT', config.server.port);
  // Throws naming PROMPTSHEON_PRECONDITION_EXECUTABLES when a listed program is not an absolute, normalized path.
  ExecutableAllowList.of(config.preconditions?.executables ?? []);
  if (config.server.rateLimitMax !== undefined
    && (!Number.isInteger(config.server.rateLimitMax) || config.server.rateLimitMax < 1)) {
    throw new Error('PROMPTSHEON_RATE_LIMIT_MAX must be a positive integer');
  }
  if (config.server.autoEvalSampleRate !== undefined
    && (!Number.isFinite(config.server.autoEvalSampleRate) || config.server.autoEvalSampleRate < 0 || config.server.autoEvalSampleRate > 1)) {
    throw new Error('PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE must be between 0 and 1');
  }
  const votes = config.llm.judgeVotes;
  if (votes !== undefined && (!Number.isInteger(votes) || votes < 1 || votes > MAX_JUDGE_VOTES || votes % 2 === 0)) {
    throw new Error(`PROMPTSHEON_JUDGE_VOTES must be an odd integer from 1 to ${MAX_JUDGE_VOTES}`);
  }
  if (!Number.isInteger(config.llm.maxRetries) || config.llm.maxRetries < 0) {
    throw new Error('PROMPTSHEON_LLM_MAX_RETRIES must be a non-negative integer');
  }
  if (!Number.isFinite(config.llm.timeoutMs) || config.llm.timeoutMs <= 0) {
    throw new Error('PROMPTSHEON_LLM_TIMEOUT_MS must be greater than zero');
  }
  if (config.llm.allowUnpricedModels !== undefined && typeof config.llm.allowUnpricedModels !== 'boolean') {
    throw new Error('PROMPTSHEON_ALLOW_UNPRICED_MODELS must be a boolean');
  }
  for (const [key, value] of [
    ['PROMPTSHEON_COST_PER_INVOCATION_USD', config.costCaps?.perInvocationUsd],
    ['PROMPTSHEON_COST_ORG_DAILY_USD', config.costCaps?.orgDailyUsd],
    ['PROMPTSHEON_COST_CAPABILITY_DAILY_USD', config.costCaps?.capabilityDailyUsd],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      throw new Error(`${key} must be a positive finite number`);
    }
  }
  if (!Number.isInteger(config.selfEvolve.defaultCooldownSec) || config.selfEvolve.defaultCooldownSec < 0) {
    throw new Error('PROMPTSHEON_SELF_EVOLVE_COOLDOWN_SEC must be a non-negative integer');
  }
  if (!Number.isInteger(config.selfEvolve.maxConcurrent) || config.selfEvolve.maxConcurrent < 1) {
    throw new Error('PROMPTSHEON_SELF_EVOLVE_MAX_CONCURRENT must be a positive integer');
  }
  const cycleBudget = config.selfEvolve.cycleBudgetUsd;
  if (cycleBudget !== undefined && (!Number.isFinite(cycleBudget) || cycleBudget <= 0)) {
    throw new Error('PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD must be a positive finite number');
  }
  const busyTimeout = config.server.dbBusyTimeoutMs;
  if (busyTimeout !== undefined && (!Number.isInteger(busyTimeout) || busyTimeout < 0 || busyTimeout > MAX_DB_BUSY_TIMEOUT_MS)) {
    throw new Error(`PROMPTSHEON_DB_BUSY_TIMEOUT_MS must be an integer from 0 to ${MAX_DB_BUSY_TIMEOUT_MS}`);
  }
  if (config.server.migrationLockTimeoutMs !== undefined) validateMigrationLockTimeout(config.server.migrationLockTimeoutMs);
  validateSseLimits(config.server);
  validateExecutionTiming(config.execution);
  validateAuditReplica(config.auditReplica, isProduction);
  if (config.metrics !== undefined && config.metrics.token.length < MIN_SECRET_LENGTH) {
    throw new Error(`PROMPTSHEON_METRICS_TOKEN must be at least ${MIN_SECRET_LENGTH} characters`);
  }
}

/**
 * Rejects event-stream caps that are not positive integers, or a per-principal cap above the
 * process-wide one, which could never be reached.
 */
function validateSseLimits(server: AppConfig['server']): void {
  const { sseMaxConnectionsPerPrincipal: perPrincipal, sseMaxConnections: total } = server;
  if (perPrincipal !== undefined && (!Number.isInteger(perPrincipal) || perPrincipal < 1)) {
    throw new Error('PROMPTSHEON_SSE_MAX_CONNECTIONS_PER_PRINCIPAL must be a positive integer');
  }
  if (total !== undefined && (!Number.isInteger(total) || total < 1)) {
    throw new Error('PROMPTSHEON_SSE_MAX_CONNECTIONS must be a positive integer');
  }
  if (perPrincipal !== undefined && total !== undefined && perPrincipal > total) {
    throw new Error('PROMPTSHEON_SSE_MAX_CONNECTIONS_PER_PRINCIPAL must not exceed PROMPTSHEON_SSE_MAX_CONNECTIONS');
  }
}

/**
 * Rejects unsafe audit replica settings. A token is accepted only on a replica and must be at
 * least 32 characters; a production replica must have one. Outside production a replica without
 * a token boots but serves no replication routes, so ingest stays closed either way.
 */
function validateAuditReplica(replica: AppConfig['auditReplica'], isProduction: boolean): void {
  if (replica === undefined) return;
  const token = replica.ingestToken;
  if (token !== undefined && !replica.enabled) {
    throw new Error('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN is set but PROMPTSHEON_AUDIT_REPLICA is not enabled');
  }
  if (token !== undefined && token.length < MIN_SECRET_LENGTH) {
    throw new Error(`PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (replica.enabled && token === undefined && isProduction) {
    throw new Error('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN is required when PROMPTSHEON_AUDIT_REPLICA is enabled in production');
  }
}

/**
 * Rejects a job lease too short to survive a busy event loop, and a
 * heartbeat that would not renew the lease at least twice before it lapses:
 * one failed renewal must never let another worker take a live job.
 */
function validateExecutionTiming(execution: AppConfig['execution']): void {
  if (execution === undefined) return;
  if (!Number.isInteger(execution.leaseMs) || execution.leaseMs < MIN_EXECUTION_LEASE_MS || execution.leaseMs > MAX_EXECUTION_LEASE_MS) {
    throw new Error(`PROMPTSHEON_EXECUTION_LEASE_MS must be an integer from ${MIN_EXECUTION_LEASE_MS} to ${MAX_EXECUTION_LEASE_MS}`);
  }
  if (!Number.isInteger(execution.heartbeatMs) || execution.heartbeatMs < 1 || execution.heartbeatMs * 2 > execution.leaseMs) {
    throw new Error('PROMPTSHEON_EXECUTION_HEARTBEAT_MS must be a positive integer of at most half PROMPTSHEON_EXECUTION_LEASE_MS');
  }
}

/**
 * The startup warning for an authenticated server with no platform operator
 * organization (`PROMPTSHEON_OPERATOR_ORG_ID`): the admins of the
 * organization that onboarded the install then operate the platform (read
 * and rotate the vault key, change install-wide settings), which a
 * multi-tenant install should name explicitly. Returns undefined when there
 * is nothing to warn about: authentication is off (the development principal
 * operates the platform) or an operator organization is named.
 */
export function platformOperatorWarning(config: AppConfig): string | undefined {
  if (!config.auth.enabled || config.auth.operatorOrganizationId) return undefined;
  return 'PROMPTSHEON_OPERATOR_ORG_ID is not set: the admins of the organization that onboarded the install operate the platform (vault key, install-wide settings); set it to name the operating organization';
}
