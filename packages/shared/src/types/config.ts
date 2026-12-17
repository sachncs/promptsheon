/** LLM providers this server can call. Every provider is a real, billed API. */
export const LLM_PROVIDERS = ['openai', 'anthropic', 'bedrock', 'custom'] as const;

/** One of {@link LLM_PROVIDERS}. */
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

/** True when `value` names a provider in {@link LLM_PROVIDERS}. */
export function isLlmProvider(value: unknown): value is LlmProvider {
  return typeof value === 'string' && (LLM_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Provider used when neither the environment nor a manifest names one.
 * Paired with {@link DEFAULT_LLM_MODEL}, which must have a verified price so
 * the default setup works under the cost caps.
 */
export const DEFAULT_LLM_PROVIDER = 'anthropic';

/** Model used when neither the environment nor a manifest names one: the cheapest priced Claude model. */
export const DEFAULT_LLM_MODEL = 'claude-haiku-5-5';

/**
 * Default time one manifest node may run, model calls and tool loop
 * included, before it fails. Long enough for a Claude tool loop of several
 * turns; a node that needs longer sets `runtime.nodeTimeoutMs`.
 */
export const DEFAULT_NODE_TIMEOUT_MS = 120_000;

/**
 * Default lease a worker holds on a claimed durable job. A worker that dies
 * (kill -9, a lost host) stops renewing, so another worker takes its job
 * within about this long; a live worker renews it on every heartbeat.
 */
export const DEFAULT_EXECUTION_LEASE_MS = 30_000;

/**
 * Default interval at which a worker renews the lease of each job it runs.
 * A third of {@link DEFAULT_EXECUTION_LEASE_MS}, so two renewals in a row can
 * fail (a locked database, a busy event loop) before a live job is taken.
 */
export const DEFAULT_EXECUTION_HEARTBEAT_MS = 10_000;

/**
 * Default time a statement waits for another connection's write lock before
 * it fails with `SQLITE_BUSY`. better-sqlite3 waits synchronously, so the
 * whole process (every request it serves) stalls for as long as this; it is
 * kept short, and a request that runs out of it is answered 503 with
 * Retry-After instead.
 */
export const DEFAULT_DB_BUSY_TIMEOUT_MS = 250;

/**
 * Default time a booting server waits for the write lock another process
 * holds, such as a second server migrating the same database, before it gives
 * up and stops the boot. Far longer than {@link DEFAULT_DB_BUSY_TIMEOUT_MS}:
 * nothing is served while migrating, so the wait stalls no request.
 */
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 120_000;

/**
 * Configured base URL of each HTTP provider, one per provider. A provider's
 * key is only ever sent to its own base (or, absent one, its own environment
 * variable or vendor API), never to another provider's: the custom endpoint's
 * base is a third-party host that must not receive the Anthropic or OpenAI key.
 */
export interface LlmBaseUrls {
  /** Anthropic-compatible endpoint for the `anthropic` provider; unset means `ANTHROPIC_BASE_URL`, then the Anthropic API. */
  anthropic?: string;
  /** OpenAI-compatible endpoint for the `openai` provider; unset means `OPENAI_BASE_URL`, then the OpenAI API. */
  openai?: string;
  /** Endpoint of the `custom` provider (the `llm.customBaseUrl` setting); unset means `LLM_BASE_URL`. */
  custom?: string;
}

/** Provider credentials held in memory; never logged or returned by the API. */
export interface LlmCredentials {
  openaiApiKey?: string;
  anthropicApiKey?: string;
  customApiKey?: string;
  bedrock?: {
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
}

/**
 * Immutable server configuration loaded from the environment: server, LLM, cost caps,
 * authentication, self-evolve and audit replica settings.
 */
export interface AppConfig {
  server: {
    port: number;
    host: string;
    dbPath: string;
    casPath: string;
    frontendPath: string;
    corsOrigin: string;
    logLevel: string;
    nodeEnv: string;
    fipsMode: boolean;
    /** Hosts permitted for outbound evaluation requests. */
    evalAllowedHosts?: string[];
    /** Whether evaluation requests may target private network addresses. */
    allowPrivateNetworks?: boolean;
    /** Enable the dedicated end-to-end browser session helper. */
    e2eSessionEnabled?: boolean;
    /** Optional Cedar policy file loaded during startup. */
    policyFile?: string;
    /** Maximum requests per minute per rate-limit key. */
    rateLimitMax?: number;
    /** Optional OpenTelemetry exporter endpoint. */
    otelEndpoint?: string;
    /** Fraction of completed executions evaluated asynchronously (0..1). */
    autoEvalSampleRate?: number;
    /**
     * Whether failure injection (chaos testing) is available (`PROMPTSHEON_CHAOS_ENABLED`,
     * default false). Never allowed in production.
     */
    chaosEnabled?: boolean;
    /**
     * Milliseconds a statement waits on another connection's write lock
     * (`PROMPTSHEON_DB_BUSY_TIMEOUT_MS`, default
     * {@link DEFAULT_DB_BUSY_TIMEOUT_MS}). The wait blocks the whole process.
     */
    dbBusyTimeoutMs?: number;
    /**
     * Milliseconds a migrating server waits on another process's write lock
     * at boot (`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS`, default
     * {@link DEFAULT_MIGRATION_LOCK_TIMEOUT_MS}). Running out stops the boot.
     */
    migrationLockTimeoutMs?: number;
    /**
     * Event streams (`GET /api/events/:channel`) one principal may hold open
     * at once (`PROMPTSHEON_SSE_MAX_CONNECTIONS_PER_PRINCIPAL`); absent means
     * the server's default. Past it, a new stream is refused with 429.
     */
    sseMaxConnectionsPerPrincipal?: number;
    /**
     * Event streams the process holds open at once across every caller
     * (`PROMPTSHEON_SSE_MAX_CONNECTIONS`); absent means the server's default.
     */
    sseMaxConnections?: number;
  };
  /**
   * Lease timing of the durable job worker. Optional so hand-built configs
   * stay valid; absent means {@link DEFAULT_EXECUTION_LEASE_MS} and
   * {@link DEFAULT_EXECUTION_HEARTBEAT_MS}.
   */
  execution?: {
    /** How long a claimed job stays the worker's without renewal (`PROMPTSHEON_EXECUTION_LEASE_MS`). */
    leaseMs: number;
    /** How often a live worker renews each lease it holds (`PROMPTSHEON_EXECUTION_HEARTBEAT_MS`); at most half the lease. */
    heartbeatMs: number;
  };
  /**
   * Precondition commands. Optional so hand-built configs stay valid; absent
   * or with no executables, this server runs no precondition, and every
   * invocation of a capability with an enabled one is refused.
   */
  preconditions?: {
    /**
     * Absolute paths of the only programs a precondition may run
     * (`PROMPTSHEON_PRECONDITION_EXECUTABLES`, comma-separated), matched exactly.
     */
    executables: string[];
    /**
     * The OS account (name or numeric uid) every precondition runs as
     * (`PROMPTSHEON_PRECONDITION_USER`); absent, they run as the server's
     * user. When set, the server refuses to start unless it can start
     * processes as that account, and the account is neither root nor its own.
     */
    user?: string;
  };
  llm: {
    defaultProvider: string;
    defaultModel: string;
    apiKeyEnvVar: string;
    maxRetries: number;
    timeoutMs: number;
    /**
     * Permit models with no verified price (see the server's price table).
     * Their spend cannot be measured, so cost caps cannot bind them; the
     * default is to refuse such models whenever caps apply.
     */
    allowUnpricedModels?: boolean;
    /**
     * Independent judge calls per evaluation verdict, combined by majority
     * (odd, 1-9). Judges run without sampling controls, so one call can land
     * either side of the pass line; voting makes the verdict reproducible and
     * records how many calls agreed. Defaults to 1 when unset.
     */
    judgeVotes?: number;
    /** Each provider's configured endpoint; see {@link LlmBaseUrls}. */
    baseUrls?: LlmBaseUrls;
    credentials?: LlmCredentials;
  };
  /**
   * USD spend caps enforced by the executor. Optional so hand-built configs
   * stay valid; the server falls back to the documented defaults.
   */
  /**
   * Daily check of the ledger against what Anthropic billed. Off unless an
   * Admin API key is configured; the key never leaves the cost-report client.
   */
  costReconciliation?: {
    /** Anthropic Admin API key (`sk-ant-admin...`), read from `PROMPTSHEON_ANTHROPIC_ADMIN_KEY`. */
    anthropicAdminApiKey: string;
    /** Restricts the provider's figures to the API key this server bills with (`apikey_...`), when the organization uses others. */
    anthropicApiKeyId?: string;
  };
  costCaps?: {
    /** Hard limit on the estimated cost of a single model call. */
    perInvocationUsd: number;
    /** Rolling 24-hour limit per organization. */
    orgDailyUsd: number;
    /** Rolling 24-hour limit per capability. */
    capabilityDailyUsd: number;
  };
  auth: {
    enabled: boolean;
    jwtSecret: string;
    /** Optional SCIM bearer token, loaded only at the composition root. */
    scimBearerToken?: string;
    /** Organization that owns the configured SCIM provisioning token. */
    scimOrganizationId?: string;
    /**
     * Organization whose admins operate the platform: only they may read the
     * platform-wide vault keyring and rotate its key. Unset, no member may.
     */
    operatorOrganizationId?: string;
    /** Optional SVID verification key, loaded only at the composition root. */
    svidPublicKeyPem?: string;
  };
  selfEvolve: {
    enabled: boolean;
    defaultCooldownSec: number;
    maxConcurrent: number;
    /** USD a single self-evolve cycle may spend on executions, judges and revisions (default 1). */
    cycleBudgetUsd?: number;
  };
  /**
   * Prometheus scrape settings. Absent means `GET /metrics` does not exist.
   */
  metrics?: {
    /**
     * Shared secret a scraper presents as `Authorization: Bearer <token>`
     * (`PROMPTSHEON_METRICS_TOKEN`). A system credential, never an
     * organization's API key; loaded only at the composition root.
     */
    token: string;
  };
  /**
   * Signing of compliance exports (the evidence export and the audit report).
   * Absent means those exports are served unsigned.
   */
  exportSigning?: {
    /**
     * Path of a PKCS#8 PEM Ed25519 private key
     * (`PROMPTSHEON_EXPORT_SIGNING_KEY_FILE`). Only the path is configuration:
     * the key is read once at the composition root and never logged or served.
     */
    privateKeyFile: string;
    /**
     * Path of a file of SPKI PEM Ed25519 public keys this deployment signed
     * with before a key rotation (`PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE`).
     * They are served with their key ids so earlier exports still verify.
     */
    retiredPublicKeysFile?: string;
  };
  /**
   * Audit replication settings of a server that receives the audit chain from a primary.
   * Optional so hand-built configs stay valid; absent means the server is not a replica.
   */
  auditReplica?: {
    /** Whether this server runs as an audit replica (`PROMPTSHEON_AUDIT_REPLICA`). */
    enabled: boolean;
    /**
     * Shared secret the primary's replicator presents as `Authorization: Bearer <token>`
     * (`PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN`). A system credential, never an
     * organization's API key; loaded only at the composition root.
     */
    ingestToken?: string;
  };
}
