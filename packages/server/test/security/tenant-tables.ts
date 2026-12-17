/**
 * Reviewed tenant classification of every table the migrations create, for `tenant-schema.test.ts`.
 *
 * Each table is classed by who its rows belong to, decided by reading the migration that creates
 * it and the repo that reads it. Adding a table to a migration without classing it here fails the
 * suite on purpose: the author has to say how the new table is kept inside one organization.
 */

/** The table carries its own organization column. */
export interface TenantTable {
  readonly kind: 'tenant';
  /**
   * The organization column(s). More than one only where the schema keeps two copies in step;
   * a statement that names any of them counts as scoped.
   */
  readonly columns: readonly [string, ...string[]];
}

/**
 * One hop of a tenant-via-parent chain: `column` on this table points at `parentColumn` on
 * `parent`. `enforced: 'fk'` means the migration declares the foreign key; `'logical'` means the
 * link is only by convention (no foreign key), and `why` says where it comes from.
 */
export type ParentLink =
  | { readonly column: string; readonly parent: string; readonly parentColumn: string; readonly enforced: 'fk' }
  | { readonly column: string; readonly parent: string; readonly parentColumn: string; readonly enforced: 'logical'; readonly why: string };

/**
 * The table belongs to one organization through its parent. The full chain is this link followed
 * by the parent's own classification, until a `tenant` table is reached.
 */
export interface TenantViaParentTable {
  readonly kind: 'tenant-via-parent';
  readonly link: ParentLink;
}

/** Deliberately shared across organizations. */
export interface GlobalTable {
  readonly kind: 'global';
  readonly reason: string;
}

/** Belongs to a person across organizations. */
export interface UserTable {
  readonly kind: 'user';
  readonly reason: string;
}

/** How one table's rows are kept to an organization. */
export type TableClass = TenantTable | TenantViaParentTable | GlobalTable | UserTable;

const tenant = (...columns: [string, ...string[]]): TenantTable => ({ kind: 'tenant', columns });
const via = (column: string, parent: string, parentColumn = 'id'): TenantViaParentTable => ({
  kind: 'tenant-via-parent',
  link: { column, parent, parentColumn, enforced: 'fk' },
});
const viaLogical = (column: string, parent: string, parentColumn: string, why: string): TenantViaParentTable => ({
  kind: 'tenant-via-parent',
  link: { column, parent, parentColumn, enforced: 'logical', why },
});
const global = (reason: string): GlobalTable => ({ kind: 'global', reason });

/**
 * Every table in the migrated schema except SQLite's own (`sqlite_*`), the migration bookkeeping
 * table (`_migrations`) and FTS5 shadow tables (`*_data`, `*_idx`, ...). Shadow tables are left out
 * because SQLite owns them: they are only reachable through their virtual table, which is classed.
 */
export const TABLE_CLASSES: Readonly<Record<string, TableClass>> = {
  // Organization roots and membership.
  orgs: tenant('id'),
  org_members: tenant('org_id'),
  // Migration 025 renamed org_id to organisation_id but kept both; the repos write both and
  // filter on either, so either counts.
  teams: tenant('organisation_id', 'org_id'),
  team_members: via('team_id', 'teams'),
  users: {
    kind: 'user',
    reason: 'a person can belong to several organizations through org_members; users.org_id is only the legacy home organization',
  },

  // Workspace tree: workspaces -> projects -> capabilities -> versions/releases/datasets.
  workspaces: tenant('org_id'),
  projects: via('workspace_id', 'workspaces'),
  capabilities: via('project_id', 'projects'),
  capability_versions: via('capability_id', 'capabilities'),
  // The settings a version was built with carry the version's organization, so every read is scoped directly.
  capability_version_settings: tenant('organization_id'),
  capability_repo_bindings: via('capability_id', 'capabilities'),
  capability_contracts: via('capability_id', 'capabilities'),
  capability_cost_rollups: tenant('org_id'),
  preconditions: via('capability_id', 'capabilities'),
  lineage_edges: via('capability_id', 'capabilities'),
  self_evolve_state: viaLogical('capability_id', 'capabilities', 'id', 'migration 019 declares no foreign key; capability_id is a capabilities.id'),
  datasets: via('capability_id', 'capabilities'),
  dataset_cases: via('dataset_id', 'datasets'),
  releases: via('capability_id', 'capabilities'),
  approvals: via('release_id', 'releases'),
  release_overlays: via('release_id', 'releases'),
  release_transitions: via('release_id', 'releases'),
  experiment_variants: via('release_id', 'releases'),
  experiment_assignments: via('experiment_id', 'experiment_variants'),
  eval_runs: via('release_id', 'releases'),
  eval_results: via('run_id', 'eval_runs'),
  eval_suites: via('capability_id', 'capabilities'),
  eval_suite_versions: via('suite_id', 'eval_suites'),
  eval_suite_runs: via('suite_id', 'eval_suites'),
  eval_suite_trial_results: via('run_id', 'eval_suite_runs'),
  eval_suite_run_supplied_trials: via('run_id', 'eval_suite_runs'),
  eval_suite_datasets: via('suite_id', 'eval_suites'),
  eval_incident_proposals: via('suite_id', 'eval_suites'),
  human_review_queue: via('suite_id', 'eval_suites'),
  // capability_version_id is ON DELETE SET NULL, so an execution whose version is deleted no
  // longer reaches an organization at all.
  executions: via('capability_version_id', 'capability_versions'),
  execution_replays: via('original_execution_id', 'executions'),
  recommendations: via('capability_version_id', 'capability_versions'),
  decisions: viaLogical('recommendation_id', 'recommendations', 'id', 'migration 001 declares recommendation_id UNIQUE but no foreign key'),
  schedules: via('workspace_id', 'workspaces'),
  agent_specifications: via('workspace_id', 'workspaces'),
  enforcer_state: viaLogical('workspace_id', 'workspaces', 'id', 'migration 012 keys rows by (workspace_id, kind) without a foreign key'),

  // Repositories (version control).
  repositories: via('workspace_id', 'workspaces'),
  branches: via('repository_id', 'repositories'),
  tags: via('repository_id', 'repositories'),
  repo_commits: via('repository_id', 'repositories'),
  repo_trees: via('repository_id', 'repositories'),
  repo_pinned_trees: via('repository_id', 'repositories'),
  repo_commit_trees: via('repository_id', 'repositories'),
  merge_requests: via('repository_id', 'repositories'),
  merge_request_approvals: via('merge_request_id', 'merge_requests'),
  merge_request_comments: via('merge_request_id', 'merge_requests'),

  // Durable execution, intents and manifests.
  execution_jobs: tenant('organization_id'),
  execution_attempts: via('job_id', 'execution_jobs'),
  execution_checkpoints: via('execution_id', 'execution_jobs'),
  node_runs: viaLogical('execution_id', 'execution_jobs', 'id', 'the executor records the durable job id (durable-execution-service passes job.id as executionId); migration 022 declares no foreign key'),
  run_events: tenant('organization_id'),
  intents: tenant('org_id'),
  intent_versions: via('intent_id', 'intents'),
  intent_plans: via('intent_id', 'intent_versions', 'intent_id'),
  intent_builds: via('intent_id', 'intent_plans', 'intent_id'),
  intent_grant_requests: via('build_id', 'intent_builds'),
  manifest_dag: tenant('organization_id'),
  manifest_approvals: via('manifest_id', 'manifest_dag'),
  goal_evolution_state: tenant('organization_id'),
  mutation_proposals: tenant('organization_id'),
  self_evolve_cycles: tenant('org_id'),
  agent_memories: tenant('organization_id'),
  agent_identities: tenant('organization_id'),
  conversation_sessions: tenant('organization_id'),
  conversation_session_messages: via('session_id', 'conversation_sessions'),

  // Observability, cost and governance.
  trace_runs: tenant('organization_id'),
  trace_spans: via('trace_run_id', 'trace_runs'),
  trace_scores: via('trace_run_id', 'trace_runs'),
  evidence_records: tenant('organization_id'),
  decision_records: tenant('organization_id'),
  autonomy_settings: tenant('organization_id'),
  cost_ledger: tenant('org_id'),
  cost_budgets: tenant('organization_id'),
  cost_forecast_snapshots: tenant('organization_id'),
  user_quotas: tenant('organization_id'),
  user_quota_reservations: tenant('organization_id'),
  canary_live_scores: tenant('organization_id'),
  alert_rules: tenant('organization_id'),
  alerts: tenant('organization_id'),
  alert_rule_notification_groups: via('alert_rule_id', 'alert_rules'),
  audit_entries: tenant('organization_id'),
  audit_archive: tenant('organization_id'),
  prompt_scans: tenant('organization_id'),

  // Integrations, keys and secrets.
  api_keys: tenant('organization_id'),
  sso_configs: tenant('organization_id'),
  sso_identities: tenant('organization_id'),
  signing_keys: tenant('organization_id'),
  vault_secrets: tenant('organization_id'),
  org_exports: tenant('organization_id'),
  incoming_webhooks: tenant('organization_id'),
  incoming_webhook_deliveries: tenant('organization_id'),
  outgoing_webhooks: tenant('organization_id'),

  // Knowledge and search (FTS5 virtual tables carry the organization as an unindexed column).
  knowledge_concepts: tenant('organization_id'),
  knowledge_chunks: tenant('organization_id'),
  knowledge_log: tenant('organization_id'),
  knowledge_fts: tenant('organization_id'),
  knowledge_chunks_fts: tenant('organization_id'),
  search_index: tenant('organization_id'),

  // Red teaming.
  red_team_attacks: tenant('organization_id'),
  red_team_campaigns: tenant('organization_id'),
  red_team_findings: tenant('organization_id'),
  red_team_outcomes: via('campaign_id', 'red_team_campaigns'),
  redteam_runs: tenant('organization_id'),
  redteam_packs: global('built-in red-team seed packs read by every organization; only POST /api/redteam/install-seeds (platform operator) writes them, from the fixed SEEDS list'),
  redteam_cases: global('cases of the built-in redteam_packs seed corpus, written only by the operator install-seeds route'),

  // Install-wide state.
  feature_flags: global('install-wide feature flags, managed by platform operators'),
  system_config: global('install-wide settings, readable and writable only by platform operators (routes/settings.ts); per-org retention keys embed the org id in the key'),
  vault_keyring: global('install-wide envelope-encryption keyring that wraps every organization\'s vault secrets'),
  vault_state: global('install-wide wrapped data key singleton; no server code reads it today'),
  provider_keys: global('install-wide LLM provider credentials from the Go-era schema; no server code reads it today'),
  install_onboarding: global('singleton (CHECK id = 0) one-way flag that the install has been onboarded, latched by triggers when the first admin appears; holds only a timestamp'),
  audit_chain_state: global('singleton head (CHECK id = 0) of the one install-wide audit hash chain'),
  ws_state: global('singleton SSE hub id counter (CHECK id = 0); no server code reads it today'),
  evolution_leases: global('cross-replica coordination leases; the lease key names the work item and holds no tenant data'),
  cost_reconciliations: global('one row per day comparing the provider invoice (one install-wide account) with the whole ledger'),
  llm_response_cache: global('rows are keyed by a sha256 that includes the caller\'s org:actor scope (llm/gateway.ts cacheKey), so no row is reachable without that scope'),
  repo_blobs: global('content-addressed blobs (oid = sha256 of content), reached only through repository-scoped repo_trees rows'),
  svid_revocations: global('revocation list keyed by the full SVID token; a lookup needs the token itself'),
  idempotency_cache: global('Go-era replay cache keyed only by the Idempotency-Key header; IdempotencyRepo is constructed but has no callers today, and must gain an organization before it does'),
  notification_groups: global('Go-era table with no organization column; no server code reads it today, and it must gain an organization before alert routing uses it'),
  bandit_arm_counters: global('Go-era bandit counters keyed by arm and replica; no server code reads it today'),
};
