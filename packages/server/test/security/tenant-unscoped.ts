/**
 * Reviewed SQL statements that touch a tenant table without naming the organization, for
 * `tenant-schema.test.ts`. A statement is matched by file and exact normalized SQL (comments
 * removed, whitespace collapsed), so editing a listed statement brings it back for review. The
 * line in `at` locates it for a reader and is not matched, because unrelated edits move it.
 *
 * Each entry was decided by reading every production caller of the enclosing method.
 */

/** Identifies one scanned statement. */
export interface UnscopedStatementRef {
  /** `file:line` relative to packages/server; the line is informational. */
  readonly at: string;
  /** For a `BaseRepo` method a subclass inherits: `<subclass file> <Class>.<method>`. */
  readonly inheritedBy?: string;
  /** The normalized statement, exactly as the scan prints it. */
  readonly sql: string;
}

/**
 * Why an unscoped statement cannot reach another organization's rows:
 * - `unused`: no production caller in src/ today. Deleting the method is the better fix; until
 *   then the entry keeps it visible, and wiring it into a route must come with an org check.
 * - `caller-scoped`: every caller proves the row (or its parent) is in the caller's organization
 *   before or after the statement, or the id is one the server itself just generated.
 * - `cross-org-by-design`: a background sweep, startup migration, install-wide metric or
 *   platform-operator path that works across organizations and returns nothing to a tenant.
 */
export type UnscopedBasis = 'unused' | 'caller-scoped' | 'cross-org-by-design';

/** A statement that is unscoped by design; `reason` says what keeps it inside one organization. */
export interface AllowedUnscopedStatement extends UnscopedStatementRef {
  readonly basis: UnscopedBasis;
  readonly reason: string;
}

/** A statement that lets one organization reach another's rows today. */
export interface UnscopedFinding extends UnscopedStatementRef {
  /** The request path that reaches it. */
  readonly route: string;
  /** Who calls what with which id, and what they see or change. */
  readonly scenario: string;
}

/** Statements reviewed as legitimately unscoped. */
export const UNSCOPED_ALLOWLIST: readonly AllowedUnscopedStatement[] = [
  {
    at: 'src/audit/chain.ts:252',
    sql: 'SELECT id, user_id AS userId, action, resource, details, timestamp, previous_hash AS previousHash, entry_hash AS entryHash, timestamp_str AS timestampStr, resource_kind AS resourceKind, resource_id AS resourceId FROM audit_entries ORDER BY rowid ASC',
    basis: 'cross-org-by-design',
    reason: 'AuditChain.verify walks the install-wide hash chain and returns only valid/brokenAt; callers routes/audit.ts:110, audit-report.ts:124, restore-drill-cli.ts:91 return no rows',
  },
  {
    at: 'src/audit/chain.ts:307',
    sql: 'SELECT MAX(rowid) AS rowid FROM audit_entries',
    basis: 'cross-org-by-design',
    reason: 'verificationStateKey reads MAX(rowid) of the install-wide chain for an in-memory cache key; nothing is returned to callers (audit/chain.ts:307)',
  },
  {
    at: 'src/audit/chain.ts:315',
    sql: 'SELECT organization_id AS organizationId FROM audit_entries WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'organizationOfEntry is called only at routes/audit.ts:113, which reveals brokenAt only when the entry\'s org equals organizationIdOf(request) (audit.ts:114)',
  },
  {
    at: 'src/audit/chain.ts:359',
    sql: 'SELECT ae.rowid AS position, ae.id, ae.user_id AS userId, ae.action, ae.resource, ae.details, ae.timestamp, ae.previous_hash AS previousHash, ae.entry_hash AS entryHash, ae.timestamp_str AS timestampStr, ae.resource_kind AS resourceKind, ae.resource_id AS resourceId FROM audit_entries ae WHERE ${clauses.join(\' AND \')} ORDER BY ae.rowid ASC LIMIT ?',
    basis: 'caller-scoped',
    reason: 'pageForOrganization\'s WHERE always starts with ae.organization_id = ? (audit/chain.ts:345); its only caller, audit-report.ts:126, passes organizationIdOf(request)',
  },
  {
    at: 'src/audit/chain.ts:421',
    sql: 'SELECT entry_hash AS entryHash FROM audit_entries WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'ingest() idempotency lookup by id, reached only from POST /api/audit/ingest behind the replica-token preHandler (routes/audit.ts:151) and the operator replication target',
  },
  {
    at: 'src/replication/cli.ts:86',
    sql: 'SELECT id, user_id, action, resource, details, timestamp, previous_hash, entry_hash, timestamp_str, resource_kind, resource_id, organization_id, rowid FROM audit_entries WHERE rowid > ? ORDER BY rowid ASC LIMIT 500',
    basis: 'cross-org-by-design',
    reason: 'replication/cli.ts:86 is an operator daemon shipping the whole install chain to an operator-configured replica; not request-driven',
  },
  {
    at: 'src/repos/agent-specification.ts:129',
    sql: 'SELECT COUNT(*) AS count FROM agent_specifications WHERE ${conditions.join(\' AND \')}',
    basis: 'caller-scoped',
    reason: 'list() WHERE always starts with workspace_id = ? (agent-specification.ts:121); its caller routes/agent-specification.ts:152 runs requireWorkspace -> workspaceRepo.findByIdInOrg first',
  },
  {
    at: 'src/repos/agent-specification.ts:130',
    sql: 'SELECT * FROM agent_specifications WHERE ${conditions.join(\' AND \')} ORDER BY created_at DESC, hash DESC LIMIT ? OFFSET ?',
    basis: 'caller-scoped',
    reason: 'list() WHERE always starts with workspace_id = ?; routes/agent-specification.ts:149 checks the workspace is in the request\'s org through requireWorkspace',
  },
  {
    at: 'src/repos/api-key.ts:35',
    sql: 'SELECT * FROM api_keys WHERE key_hash = ?',
    basis: 'caller-scoped',
    reason: 'authentication lookup by the unguessable SHA-256 key hash; the organization is taken from the matched row (middleware/auth.ts:226)',
  },
  {
    at: 'src/repos/api-key.ts:80',
    sql: 'UPDATE api_keys SET last_used = ${SQL_NOW} WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'updateLastUsed runs only for the key just matched by its hash during auth (middleware/auth.ts:260); the id is never caller-supplied',
  },
  {
    at: 'src/repos/budget.ts:62',
    sql: 'SELECT * FROM cost_budgets WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'findById: create() read-back of a fresh UUID, and PATCH/DELETE /api/admin/budgets/:id, which assertOrgScope on the stored row\'s org (routes/budget.ts:96-97,110-111)',
  },
  {
    at: 'src/repos/budget.ts:109',
    sql: 'UPDATE cost_budgets SET label = ?, period = ?, limit_micros = ?, alert_threshold = ?, enabled = ?, updated_at = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'update() is only reached from PATCH /api/admin/budgets/:id after assertOrgScope on the stored row\'s org (routes/budget.ts:97-99)',
  },
  {
    at: 'src/repos/budget.ts:126',
    sql: 'DELETE FROM cost_budgets WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'delete() is only reached from DELETE /api/admin/budgets/:id after assertOrgScope on the stored row\'s org (routes/budget.ts:111-113)',
  },
  {
    at: 'src/repos/budget.ts:131',
    sql: 'UPDATE cost_budgets SET last_alerted_at = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'updateLastAlerted ids come from listBudgets(orgId) in CostForecastService.compute (analysis/forecast.ts:202,222) after the route\'s org check',
  },
  {
    at: 'src/repos/capability.ts:76',
    sql: 'SELECT c.*, w.org_id AS owning_org_id FROM capabilities c JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE c.self_evolve_enabled = 1 ORDER BY c.id',
    basis: 'cross-org-by-design',
    reason: 'listSelfEvolveEnabled feeds background monitors only (self-evolve-monitor.ts:69, observer-monitor.ts:55, auto-release-monitor.ts:44), each carrying the row\'s own org',
  },
  {
    at: 'src/repos/commit.ts:69',
    sql: 'SELECT * FROM repo_commits WHERE oid = ?',
    basis: 'caller-scoped',
    reason: 'findByOid callers check the commit\'s repository against the caller org: routes/commits.ts:93 repositoryService.get(repo, org) and routes/signing.ts:107 commitInCallerOrg',
  },
  {
    at: 'src/repos/commit.ts:119',
    sql: 'UPDATE repo_commits SET signature = ?, signed_key_id = ?, signed_at = ? WHERE oid = ?',
    basis: 'caller-scoped',
    reason: 'attachSignature is only called at routes/signing.ts:235 after commitInCallerOrg (signing.ts:107-108) confirms the commit\'s repository is in the caller\'s org',
  },
  {
    at: 'src/repos/conversation-session.ts:86',
    sql: 'UPDATE conversation_sessions SET message_count = ?, updated_at = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'inside appendMessages, after SELECT ... WHERE id = ? AND organization_id = ? returned the row in the same transaction (conversation-session.ts:75-76)',
  },
  {
    at: 'src/repos/conversation-session.ts:110',
    sql: 'SELECT 1 FROM conversation_sessions WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'importSession runs only at startup on local legacy session files (sessions/legacy-import.ts:62, index.ts:553) and only checks whether the id exists',
  },
  {
    at: 'src/repos/cost-ledger.ts:68',
    sql: 'DELETE FROM cost_ledger WHERE recorded_at <= ?',
    basis: 'cross-org-by-design',
    reason: 'age-based retention prune inside record() (cost-ledger.ts:92); deletes old rows of every org and returns nothing',
  },
  {
    at: 'src/repos/cost-ledger.ts:74',
    sql: 'SELECT COALESCE(SUM(cost_usd), 0) AS total, COALESCE(SUM(CASE WHEN estimated = 1 THEN cost_usd ELSE 0 END), 0) AS estimated FROM cost_ledger WHERE recorded_at >= ? AND recorded_at < ?',
    basis: 'cross-org-by-design',
    reason: 'spendBetween feeds only the scheduled install-wide CostReconciliationService (cost-reconciliation-service.ts:64); served by no tenant route',
  },
  {
    at: 'src/repos/dataset.ts:125',
    sql: 'DELETE FROM datasets WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'deleteInOrg runs findByIdInOrg(id, org) before this DELETE (repos/dataset.ts:143); only caller routes/dataset.ts:85 passes the request org',
  },
  {
    at: 'src/repos/decisions.ts:160',
    sql: 'SELECT id, actor_kind AS actorKind, actor_id AS actorId, action, subject_kind AS subjectKind, subject_id AS subjectId, reason, evidence, autonomy_level AS autonomyLevel, cost_usd AS costUsd, scheduled, created_at AS createdAt FROM decision_records WHERE ${filters.join(\' AND \')} ORDER BY created_at DESC, rowid DESC LIMIT ?',
    basis: 'caller-scoped',
    reason: 'DecisionRepo.list WHERE always starts with organization_id = ? (decisions.ts:156); callers pass the request or row org (routes/autonomy.ts:86)',
  },
  {
    at: 'src/repos/eval-suite.ts:180',
    sql: 'SELECT s.* FROM eval_suites s ${this.capabilityScope()}${capabilityFilter} ORDER BY s.created_at DESC',
    basis: 'caller-scoped',
    reason: 'listInOrg: the interpolated capabilityScope() joins capabilities/projects/workspaces and binds w.org_id = ? (eval-suite.ts:167-173)',
  },
  {
    at: 'src/repos/eval-suite.ts:191',
    sql: 'SELECT s.* FROM eval_suites s ${this.capabilityScope()} AND s.repository_id = ? ORDER BY s.created_at DESC',
    basis: 'caller-scoped',
    reason: 'listForRepositoryInOrg: the interpolated capabilityScope() binds w.org_id = ? (eval-suite.ts:167-173)',
  },
  {
    at: 'src/repos/eval-suite.ts:201',
    sql: 'SELECT * FROM eval_suites WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'private EvalSuiteRepo.findById is only called by insert() (eval-suite.ts:308) on an id it just generated, after createInOrg checked capability and repository org',
  },
  {
    at: 'src/repos/eval-suite.ts:209',
    sql: 'SELECT s.* FROM eval_suites s ${this.capabilityScope()} AND s.id = ?',
    basis: 'caller-scoped',
    reason: 'findByIdInOrg: the interpolated capabilityScope() binds w.org_id = ? (eval-suite.ts:206-213)',
  },
  {
    at: 'src/repos/eval-suite.ts:324',
    sql: 'SELECT * FROM eval_suite_versions WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'private findVersionById is only called by insert() (eval-suite.ts:309) on a version id it just generated in the org-checked createInOrg',
  },
  {
    at: 'src/repos/eval-suite.ts:332',
    sql: 'SELECT v.* FROM eval_suite_versions v JOIN eval_suites s ON s.id = v.suite_id ${this.capabilityScope()} AND v.id = ?',
    basis: 'caller-scoped',
    reason: 'findVersionByIdInOrg joins eval_suites and the interpolated capabilityScope() binds w.org_id = ?',
  },
  {
    at: 'src/repos/eval-suite.ts:343',
    sql: 'SELECT v.* FROM eval_suite_versions v JOIN eval_suites s ON s.id = v.suite_id ${this.capabilityScope()} AND s.id = ? AND v.version = ?',
    basis: 'caller-scoped',
    reason: 'findVersionInOrg joins eval_suites and the interpolated capabilityScope() binds w.org_id = ?',
  },
  {
    at: 'src/repos/eval-suite.ts:402',
    sql: 'INSERT INTO eval_suite_trial_results (id, run_id, seq, case_id, passed, weighted_score, trial_json, grader_result_json) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM eval_suite_runs WHERE id = ? AND status = \'running\' AND attempt = COALESCE(?, attempt))',
    basis: 'caller-scoped',
    reason: 'addTrialResult is only called from EvalSuiteService.grade (eval-suite-service.ts:554) for a run start() created or resume() checked with findRunInOrg (:458)',
  },
  {
    at: 'src/repos/eval-suite.ts:425',
    sql: 'UPDATE eval_suite_runs SET pass_at_k = ?, pass_hat_k = ?, raw_score = ?, passed = ?, borderline_count = ?, status = \'completed\', finished_at = ?, error = NULL WHERE id = ? AND status = \'running\' AND attempt = COALESCE(?, attempt)',
    basis: 'caller-scoped',
    reason: 'finishRun is only called from grade() (eval-suite-service.ts:582) for a run start() created or resume() checked with findRunInOrg',
  },
  {
    at: 'src/repos/eval-suite.ts:448',
    sql: 'UPDATE eval_suite_runs SET heartbeat_at = ? WHERE id = ? AND status = \'running\' AND attempt = COALESCE(?, attempt)',
    basis: 'caller-scoped',
    reason: 'heartbeatRun is only called from the launch() heartbeat closure (eval-suite-service.ts:517) for an org-checked or server-created run',
  },
  {
    at: 'src/repos/eval-suite.ts:454',
    sql: 'SELECT 1 FROM eval_suite_runs WHERE id = ? AND status = \'running\' AND attempt = COALESCE(?, attempt)',
    basis: 'caller-scoped',
    reason: 'isRunRunning is only called from the launch() running closure (eval-suite-service.ts:518) for an org-checked or server-created run',
  },
  {
    at: 'src/repos/eval-suite.ts:470',
    sql: 'UPDATE eval_suite_runs SET status = \'running\', attempt = attempt + 1, heartbeat_at = ?, finished_at = NULL, error = NULL WHERE id = ? AND status = \'interrupted\' AND results_purged_at IS NULL RETURNING attempt',
    basis: 'caller-scoped',
    reason: 'resumeRun is only called in resume() (eval-suite-service.ts:499) after findRunInOrg(runId, org) and a suiteId match (:458-459)',
  },
  {
    at: 'src/repos/eval-suite.ts:481',
    sql: 'SELECT planned_case_ids FROM eval_suite_runs WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'plannedCaseIds is only called in resume() (eval-suite-service.ts:460) after findRunInOrg(runId, org)',
  },
  {
    at: 'src/repos/eval-suite.ts:488',
    sql: 'UPDATE eval_suite_runs SET status = \'interrupted\', finished_at = ?, error = ? WHERE status = \'running\' AND heartbeat_at IS NOT NULL AND heartbeat_at < ?',
    basis: 'cross-org-by-design',
    reason: 'failInterrupted is a timer sweeper over every org\'s stale suite runs (index.ts:609-611 via background-eval-runs.ts:321); returns only a count',
  },
  {
    at: 'src/repos/eval-suite.ts:513',
    sql: 'UPDATE eval_suite_runs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = \'running\' AND attempt = COALESCE(?, attempt)',
    basis: 'caller-scoped',
    reason: 'endRun is called from grade()/stopped() on owned runs and from cancel() after findRunInOrg (eval-suite-service.ts:530-535)',
  },
  {
    at: 'src/repos/eval-suite.ts:373',
    sql: 'SELECT d.id AS id, d.name AS name, d.sealed AS sealed, (SELECT COUNT(*) FROM dataset_cases dc WHERE dc.dataset_id = d.id) AS case_count FROM eval_suite_datasets sd JOIN datasets d ON d.id = sd.dataset_id JOIN eval_suites s ON s.id = sd.suite_id ${this.capabilityScope()} AND s.id = ? ORDER BY sd.position',
    basis: 'caller-scoped',
    reason: 'listDatasetsInOrg joins eval_suites and the interpolated capabilityScope() binds w.org_id = ?; a suite\'s datasets are of its own capability (setDatasetsInOrg)',
  },
  {
    at: 'src/repos/eval-suite.ts:639',
    sql: 'SELECT * FROM human_review_queue WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'HumanReviewRepo.findById is only called in decideInOrg (eval-suite.ts:623) after the org-scoped UPDATE changed a row',
  },
  {
    at: 'src/repos/eval-suite.ts:684',
    sql: 'SELECT DISTINCT t.case_id AS case_id FROM eval_suite_trial_results t WHERE t.run_id = ? AND NOT EXISTS ( SELECT 1 FROM human_review_queue h WHERE h.suite_run_id = t.run_id AND h.case_id = t.case_id ) ORDER BY t.id LIMIT ?',
    basis: 'caller-scoped',
    reason: 'sampleRunForLabelsInOrg confirms the run is in the org and completed (eval-suite.ts:659-667) before this select; caller routes/eval-suite.ts:584',
  },
  {
    at: 'src/repos/version.ts:90',
    sql: 'DELETE FROM capability_versions WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'VersionRepo.deleteInOrg runs it in the same transaction, after findByIdInOrg found the version in the organization and no release uses it',
  },
  {
    at: 'src/repos/eval.ts:326',
    sql: 'SELECT 1 FROM eval_runs WHERE suite_id = ? AND source = \'suite\' AND status = \'running\' AND heartbeat_at IS NOT NULL AND heartbeat_at >= ? LIMIT 1',
    basis: 'caller-scoped',
    reason: 'startSuiteRuns busy check on a suite id SuiteEvaluationService.start found with findByIdInOrg; it reads only whether the suite is running, and each run it then records is org-checked (releaseAndDatasetInOrg)',
  },
  {
    at: 'src/repos/eval.ts:92',
    sql: 'SELECT * FROM eval_runs WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'findRunById callers routes/eval.ts:160,168,324 use ids already passed through findRunByIdInOrg; insertRun/claimRun use fresh or org-checked ids',
  },
  {
    at: 'src/repos/eval.ts:202',
    sql: 'UPDATE eval_runs SET evaluation_id = ?, planned_case_ids = ?, fresh_start_reason = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'startReleaseRuns updates created.id only after createRun(..., organizationId) checked release and dataset org (eval.ts:146-160)',
  },
  {
    at: 'src/repos/eval.ts:228',
    sql: 'SELECT planned_case_ids FROM eval_runs WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'plannedCaseIds callers: routes/eval.ts:309 after findRunByIdInOrg (:288); release-evaluation-runner.ts:406,417 on runs from latestReleaseEvaluationInOrg',
  },
  {
    at: 'src/repos/eval.ts:304',
    sql: 'UPDATE eval_runs SET resumed_as = ? WHERE id = ? AND status = \'interrupted\' AND resumed_as IS NULL AND results_purged_at IS NULL',
    basis: 'caller-scoped',
    reason: 'continueRun claim UPDATE runs only after findRunByIdInOrg in resumeExternalRun (eval.ts:257) and resumeReleaseRuns (eval.ts:290)',
  },
  {
    at: 'src/repos/eval.ts:315',
    sql: 'SELECT * FROM eval_runs WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'private continueRun is reached only after findRunByIdInOrg in resumeExternalRun/resumeReleaseRuns (eval.ts:257,290)',
  },
  {
    at: 'src/repos/eval.ts:329',
    sql: 'UPDATE eval_runs SET started_by = ?, heartbeat_at = ?, total = ?, planned_case_ids = ? WHERE id = ? AND status = \'running\' AND heartbeat_at IS NULL',
    basis: 'caller-scoped',
    reason: 'claimRun is only called from POST /api/eval/run (routes/eval.ts:260) after findRunByIdInOrg(evalRunId, org) at :244',
  },
  {
    at: 'src/repos/eval.ts:343',
    sql: 'UPDATE eval_runs SET score = ?, passed = ?, failed = ?, total = ?, status = ?, finished_at = ? WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'updateRun callers routes/eval.ts:163,166 (claimed, org-checked run) and release-evaluation-runner.ts:508,510 (runs from org-scoped start/resume)',
  },
  {
    at: 'src/repos/eval.ts:350',
    sql: 'UPDATE eval_runs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'endRuns callers routes/eval.ts:159,354 (after findRunByIdInOrg) and release-evaluation-runner.ts:449 (org-created runs)',
  },
  {
    at: 'src/repos/eval.ts:357',
    sql: 'UPDATE eval_runs SET heartbeat_at = ? WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'heartbeatRuns is only called from background heartbeat closures on org-checked or created runs (routes/eval.ts:173, release-evaluation-runner.ts:301)',
  },
  {
    at: 'src/repos/eval.ts:363',
    sql: 'SELECT 1 FROM eval_runs WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'anyRunRunning is only called from background running closures on org-checked or created runs (routes/eval.ts:174, release-evaluation-runner.ts:302)',
  },
  {
    at: 'src/repos/eval.ts:379',
    sql: 'UPDATE eval_runs SET status = \'interrupted\', error = ?, finished_at = ? WHERE status = \'running\' AND heartbeat_at IS NOT NULL AND heartbeat_at < ?',
    basis: 'cross-org-by-design',
    reason: 'EvalRepo.failInterrupted is a timer sweeper over every org\'s stale eval runs (index.ts:609-611 via background-eval-runs.ts:321); returns only a count',
  },
  {
    at: 'src/repos/evidence.ts:234',
    sql: 'SELECT * FROM evidence_records WHERE ${conditions.join(\' AND \')} ORDER BY occurred_at DESC, id DESC LIMIT ?',
    basis: 'caller-scoped',
    reason: '#selectByOrganization WHERE always starts with organization_id = ? (evidence.ts:224); callers routes/evidence.ts:80,92 pass organizationIdOf(request)',
  },
  {
    at: 'src/repos/execution-checkpoint.ts:51',
    sql: 'INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS ( SELECT 1 FROM execution_jobs WHERE id = ? AND state = \'running\' AND lease_owner = ? AND attempts = ? ) ON CONFLICT(execution_id, step_id) DO UPDATE SET state = excluded.state, output = excluded.output, metadata = excluded.metadata, created_at = excluded.created_at',
    basis: 'caller-scoped',
    reason: 'ExecutionCheckpointRepo.save is only called by the worker (durable-execution-worker.ts:409); the EXISTS requires the job to be leased by that worker at that attempt',
  },
  {
    at: 'src/repos/execution-job.ts:556',
    sql: 'SELECT rowid AS enqueue_order, * FROM execution_jobs INDEXED BY idx_execution_jobs_state_created WHERE state = \'queued\' AND available_at <= ?${exclusion} ORDER BY created_at ASC, rowid ASC LIMIT 1',
    basis: 'cross-org-by-design',
    reason: 'claimNext is the durable queue claim run by the background worker (durable-execution-worker.ts:328); the claimed job keeps and is re-read under its organization_id',
  },
  {
    at: 'src/repos/execution-job.ts:562',
    sql: 'SELECT rowid AS enqueue_order, * FROM execution_jobs WHERE state = \'running\' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?${exclusion} ORDER BY created_at ASC, rowid ASC LIMIT 1',
    basis: 'cross-org-by-design',
    reason: 'claimNext expired-lease branch, background worker only (durable-execution-worker.ts:328)',
  },
  {
    at: 'src/repos/execution-job.ts:570',
    sql: 'UPDATE execution_jobs SET state = \'running\', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), error = NULL WHERE id = ? AND state = ?',
    basis: 'cross-org-by-design',
    reason: 'claimNext claim UPDATE on the row it just selected, background worker only (durable-execution-worker.ts:328)',
  },
  {
    at: 'src/repos/execution-job.ts:786',
    sql: 'UPDATE execution_jobs SET cancelled_by = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'ExecutionJobRepo.cancel runs get(organizationId, id) first (execution-job.ts:787) and this UPDATE only after the org-scoped transition() succeeds',
  },
  {
    at: 'src/repos/execution-job.ts:799',
    sql: 'UPDATE execution_attempts SET ended_at = ?, outcome = \'lease-expired\', error = \'worker lease expired\' WHERE ended_at IS NULL AND EXISTS ( SELECT 1 FROM execution_jobs j WHERE j.id = execution_attempts.job_id AND j.attempts = execution_attempts.attempt AND j.state = \'running\' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at <= ? )',
    basis: 'cross-org-by-design',
    reason: 'requeueExpired is the lease-expiry sweep across orgs run by the background worker (durable-execution-worker.ts:320); nothing is returned to a tenant',
  },
  {
    at: 'src/repos/execution-job.ts:807',
    sql: 'UPDATE execution_jobs SET state = \'queued\', available_at = ?, lease_owner = NULL, lease_expires_at = NULL, error = \'worker lease expired\' WHERE state = \'running\' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND attempts < max_attempts',
    basis: 'cross-org-by-design',
    reason: 'requeueExpired lease-expiry sweep, background worker only (durable-execution-worker.ts:320)',
  },
  {
    at: 'src/repos/execution.ts:207',
    sql: 'UPDATE executions SET replay_count = replay_count + 1 WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'incrementReplayCount is only called from ExecutionReplayService.ended (execution-replay-service.ts:196) after findByIdInOrg(originalExecutionId, org) (:172)',
  },
  {
    at: 'src/repos/execution.ts:212',
    sql: 'SELECT replay_count AS replayCount FROM executions WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'incrementReplayCount is only called from ExecutionReplayService.ended (execution-replay-service.ts:196) after findByIdInOrg(originalExecutionId, org) (:172)',
  },
  {
    at: 'src/repos/execution.ts:265',
    sql: 'SELECT r.* FROM execution_replays r JOIN executions e ON e.id = r.replay_execution_id WHERE r.original_execution_id = ? AND e.trace_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1',
    basis: 'caller-scoped',
    reason: 'findReplayOfRun is called from viewOf (execution-replay-service.ts:208) on an org-scoped job; results are returned only if both executions pass findByIdInOrg (:209-218)',
  },
  {
    at: 'src/repos/incident.ts:164',
    sql: 'UPDATE eval_incident_proposals SET status = ?, reviewed_by = ?, reviewed_at = ${SQL_NOW}, notes = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'IncidentRepo.decideInOrg runs findByIdInOrg(id, org) before this UPDATE (incident.ts:161); caller routes/incident.ts:81 passes member.orgId',
  },
  {
    at: 'src/repos/incoming-webhook.ts:134',
    sql: 'SELECT id, organization_id, workspace_id, label, agent_hash, events_json, input_mapping_json, active, created_at, updated_at, created_by FROM incoming_webhooks WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'findForDelivery is used only by IncomingWebhookService.receive (incoming-webhook-service.ts:217), which trusts nothing until the HMAC verifies with that webhook\'s own secret; the org comes from the row',
  },
  {
    at: 'src/repos/incoming-webhook.ts:251',
    sql: 'DELETE FROM incoming_webhook_deliveries WHERE received_at < ?',
    basis: 'cross-org-by-design',
    reason: 'pruneDeliveries is an install-wide retention delete run from an hourly timer (index.ts:447 -> incoming-webhook-service.ts:274); returns only a count',
  },
  {
    at: 'src/repos/install-metrics.ts:19',
    sql: 'SELECT state, COUNT(*) AS count FROM execution_jobs GROUP BY state ORDER BY state',
    basis: 'cross-org-by-design',
    reason: 'install-wide counts with no tenant ids, served only on GET /metrics behind the separate metrics bearer token (routes/metrics.ts:77,107-115)',
  },
  {
    at: 'src/repos/install-metrics.ts:21',
    sql: 'SELECT MIN(available_at) AS oldest FROM execution_jobs WHERE state = \'queued\' AND julianday(available_at) <= julianday(?)',
    basis: 'cross-org-by-design',
    reason: 'install-wide oldest due timestamp, served only on GET /metrics behind the metrics token (routes/metrics.ts:53,110)',
  },
  {
    at: 'src/repos/install-metrics.ts:24',
    sql: 'SELECT severity, COUNT(*) AS count FROM alerts WHERE status = \'active\' GROUP BY severity ORDER BY severity',
    basis: 'cross-org-by-design',
    reason: 'install-wide alert counts by severity, served only on GET /metrics behind the metrics token (routes/metrics.ts:89,110)',
  },
  {
    at: 'src/repos/manifest.ts:232',
    sql: 'SELECT cv.id, cv.capability_id, cv.version, cv.manifest, c.name, c.description, w.org_id AS organization_id FROM capability_versions cv JOIN capabilities c ON c.id = cv.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE cv.manifest_hash IS NULL OR cv.manifest_hash = \'\'',
    basis: 'cross-org-by-design',
    reason: 'ensureCutover is a startup migration (index.ts:280); each legacy version is migrated under its own w.org_id and create() refuses an org mismatch (manifest.ts:333)',
  },
  {
    at: 'src/repos/manifest.ts:333',
    sql: 'UPDATE capability_versions SET manifest_hash = ? WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'UPDATE inside migrateLegacyVersion, run only by the startup ensureCutover (index.ts:280) on ids from the org-joined scan',
  },
  {
    at: 'src/repos/mr.ts:69',
    sql: 'SELECT * FROM merge_requests WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'mrRepo.findById callers routes/mr.ts:93,145,176,197,226 each check repositoryService.get(mr.repositoryId, org) and return 404 on a miss',
  },
  {
    at: 'src/repos/mutation-proposal.ts:87',
    sql: 'SELECT * FROM mutation_proposals WHERE ${clauses.join(\' AND \')} ORDER BY created_at DESC',
    basis: 'caller-scoped',
    reason: 'listInOrg WHERE always starts with organization_id = ? (mutation-proposal.ts:75); caller routes/mutation-proposals.ts:75 passes organizationIdOf(request)',
  },
  {
    at: 'src/repos/org.ts:43',
    sql: 'SELECT * FROM orgs ORDER BY created_at DESC, rowid DESC LIMIT 1',
    basis: 'caller-scoped',
    reason: 'findLatest is only used for the System principal (index.ts:574, middleware/org-context.ts:41), which exists only when auth is disabled (middleware/auth.ts:149-154)',
  },
  {
    at: 'src/repos/org.ts:157',
    sql: 'SELECT org_id FROM org_members WHERE user_id = ? ORDER BY joined_at ASC, rowid ASC',
    basis: 'caller-scoped',
    reason: 'findOrgsForUser is keyed by the caller\'s own user id (routes/org-team.ts:66), the operator-gated first admin (routes/bootstrap.ts:146) or the install admin (llm-settings-service.ts:225)',
  },
  {
    at: 'src/repos/prompt-scan.ts:80',
    sql: 'SELECT * FROM prompt_scans WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'read-back of the freshly inserted UUID inside PromptScanRepo.record (prompt-scan.ts:83)',
  },
  {
    at: 'src/repos/prompt-scan.ts:110',
    sql: 'SELECT * FROM prompt_scans WHERE ${conds.join(\' AND \')} ORDER BY created_at DESC LIMIT ?',
    basis: 'caller-scoped',
    reason: 'conds always starts with organization_id = ?; the caller passes the request\'s org (routes/security.ts:74,83)',
  },
  {
    at: 'src/repos/red-team.ts:212',
    sql: 'SELECT 1 FROM red_team_campaigns WHERE id = ? AND status = \'running\' AND cancel_requested_at IS NULL',
    basis: 'caller-scoped',
    reason: 'shouldStop polls the campaign RedTeamService.start just created after an org-scoped version lookup (red-team-service.ts:135,151,165)',
  },
  {
    at: 'src/repos/red-team.ts:244',
    sql: 'UPDATE red_team_campaigns SET heartbeat_at = ? WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'heartbeat uses the campaign id the service itself created (red-team-service.ts:174)',
  },
  {
    at: 'src/repos/red-team.ts:253',
    sql: 'UPDATE red_team_campaigns SET status = \'interrupted\', error = \'the server stopped while the campaign ran\', completed_at = ? WHERE status = \'running\' AND COALESCE(heartbeat_at, created_at) < ?',
    basis: 'cross-org-by-design',
    reason: 'startup/background sweep of stale running campaigns (index.ts:333); returns only a logged count',
  },
  {
    at: 'src/repos/release.ts:235',
    sql: 'UPDATE releases SET status = \'rolled_back\', updated_at = ? WHERE id = ? AND status = \'active\'',
    basis: 'caller-scoped',
    reason: 'inside promoteCanaryAtomicallyInOrg after findByIdInOrg on the canary and findActivePeerInOrg (release.ts:235-236); caller release-service.ts:257',
  },
  {
    at: 'src/repos/release.ts:241',
    sql: 'UPDATE releases SET status = \'active\', canary_percent = 0, activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ? AND status = \'canary\'',
    basis: 'caller-scoped',
    reason: 'inside promoteCanaryAtomicallyInOrg after findByIdInOrg on the canary (release.ts:235); caller release-service.ts:257',
  },
  {
    at: 'src/repos/release.ts:270',
    sql: 'UPDATE releases SET status = \'rolled_back\', canary_percent = 0, updated_at = ? WHERE id = ? AND status IN (\'canary\', \'active\')',
    basis: 'caller-scoped',
    reason: 'inside rollbackAtomicallyInOrg after findByIdInOrg on both ids (release.ts:272-273); callers routes/release.ts:417, canary-rollback-service.ts:208',
  },
  {
    at: 'src/repos/release.ts:272',
    sql: 'UPDATE releases SET status = \'active\', updated_at = ? WHERE id = ? AND status IN (\'active\', \'rolled_back\')',
    basis: 'caller-scoped',
    reason: 'inside rollbackAtomicallyInOrg after findByIdInOrg on the target (release.ts:273); callers routes/release.ts:417, canary-rollback-service.ts:208',
  },
  {
    at: 'src/repos/release.ts:298',
    sql: 'UPDATE releases SET status = \'rolled_back\', canary_percent = 0, updated_at = ? WHERE id = ? AND status = \'canary\'',
    basis: 'caller-scoped',
    reason: 'inside cutCanaryInOrg after findByIdInOrg (release.ts:303); caller canary-rollback-service.ts:214 carries the org',
  },
  {
    at: 'src/repos/release.ts:392',
    sql: 'SELECT r.id AS release_id, w.org_id AS organization_id FROM releases r JOIN capabilities c ON c.id = r.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE r.status = \'canary\' ORDER BY r.created_at ASC',
    basis: 'cross-org-by-design',
    reason: 'listCanaryReleases is only called by the background CanaryRollbackMonitor.poll (canary-rollback-monitor.ts:50); each candidate carries its organizationId',
  },
  {
    at: 'src/repos/release.ts:420',
    sql: 'UPDATE releases SET canary_percent = ?, updated_at = ? WHERE id = ? AND status = \'canary\' AND canary_percent = ?',
    basis: 'caller-scoped',
    reason: 'inside raiseCanaryPercentInOrg after findByIdInOrg in the same transaction (release.ts:446); callers canary-rotation-service.ts:129, auto-release-service.ts:368',
  },
  {
    at: 'src/repos/repo.ts:128',
    sql: 'UPDATE repositories SET name = ?, description = ?, default_branch = ?, visibility = ?, min_approvers = ?, require_signed_releases = ?, updated_at = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'RepoRepo is reached only through RepositoryService (index.ts:181), whose update() first runs get(id, org) -> findByIdInOrg (repository-service.ts:41)',
  },
  {
    at: 'src/repos/repo.ts:150',
    sql: 'SELECT * FROM repositories WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'RepoRepo.findById is only called inside RepoRepo.create/update (repo.ts:113,117,147); update is guarded by RepositoryService.get(id, org)',
  },
  {
    at: 'src/repos/run-event.ts:65',
    sql: 'DELETE FROM run_events WHERE created_at < ?',
    basis: 'cross-org-by-design',
    reason: 'RunEventRepo.pruneBefore is a timed retention sweep across orgs (index.ts:452); returns nothing to a tenant',
  },
  {
    at: 'src/repos/schedule.ts:48',
    sql: 'SELECT * FROM schedules WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'ScheduleRepo.findById is reached from update/advance: PUT /api/schedules/:id after findByIdInOrg (routes/schedule.ts:77) or the background scheduler (scheduler.ts:51,77)',
  },
  {
    at: 'src/repos/schedule.ts:55',
    sql: 'SELECT s.*, w.org_id AS organization_id FROM schedules s JOIN workspaces w ON w.id = s.workspace_id WHERE s.enabled = 1 AND s.next_fire_at <= ?',
    basis: 'cross-org-by-design',
    reason: 'findDueSchedules is only called by the background Scheduler.poll (scheduler.ts:46); it returns organizationId and events go only to the owning org',
  },
  {
    at: 'src/repos/schedule.ts:124',
    sql: 'UPDATE schedules SET cron = ?, enabled = ?, next_fire_at = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'ScheduleRepo.update: PUT /api/schedules/:id only after findByIdInOrg (routes/schedule.ts:77-79), and the background scheduler disabling a due schedule (scheduler.ts:51)',
  },
  {
    at: 'src/repos/schedule.ts:144',
    sql: 'UPDATE schedules SET last_fire_at = ?, fired_count = ?, next_fire_at = ? WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'ScheduleRepo.advance is only called by the background Scheduler.poll for due schedules (scheduler.ts:77)',
  },
  {
    at: 'src/repos/self-evolve-cycle.ts:139',
    sql: 'SELECT * FROM self_evolve_cycles WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'read-back of the fresh UUID inserted in start() (self-evolve-cycle.ts:139)',
  },
  {
    at: 'src/repos/self-evolve-cycle.ts:145',
    sql: 'UPDATE self_evolve_cycles SET status = ?, baseline_score = ?, candidate_score = ?, candidate_hash = ?, proposal_id = ?, cost_usd = ?, error = ?, finished_at = ? WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'finish uses the cycle id the service created and is running (self-evolve-service.ts:402)',
  },
  {
    at: 'src/repos/self-evolve-cycle.ts:160',
    sql: 'SELECT * FROM self_evolve_cycles WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'read-back inside finish() for the service-owned cycle id (self-evolve-service.ts:402)',
  },
  {
    at: 'src/repos/self-evolve-cycle.ts:191',
    sql: 'SELECT status, cancel_requested_by FROM self_evolve_cycles WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'stopReason polls the running cycle id the service owns (self-evolve-service.ts:374,429)',
  },
  {
    at: 'src/repos/self-evolve-cycle.ts:235',
    sql: 'UPDATE self_evolve_cycles SET heartbeat_at = ? WHERE id = ? AND status = \'running\'',
    basis: 'caller-scoped',
    reason: 'heartbeat timer on the service-owned cycle id (self-evolve-service.ts:365)',
  },
  {
    at: 'src/repos/self-evolve-cycle.ts:250',
    sql: 'UPDATE self_evolve_cycles SET status = CASE WHEN cancel_requested_at IS NULL THEN \'failed\' ELSE \'cancelled\' END, error = CASE WHEN cancel_requested_at IS NULL THEN \'interrupted: the server running it stopped\' ELSE \'cancelled by \' || cancel_requested_by || \'; the server running it stopped before ending it\' END, finished_at = ? WHERE status = \'running\' AND COALESCE(heartbeat_at, started_at) < ? RETURNING *',
    basis: 'cross-org-by-design',
    reason: 'background reconcile sweep (index.ts:487, self-evolve-service.ts:313); each result is handled under its own organizationId',
  },
  {
    at: 'src/repos/signing-key.ts:70',
    sql: 'SELECT * FROM signing_keys WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'findById: create() read-back of a fresh UUID; route lookups use findByIdInOrg (routes/signing.ts:213,258; routes/release.ts:279)',
  },
  {
    at: 'src/repos/team.ts:92',
    sql: 'SELECT * FROM teams WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'TeamRepo.findById is only called inside create() on a fresh UUID (team.ts:88); routes use findByIdInOrg / addMemberInOrg / removeMemberInOrg',
  },
  {
    at: 'src/repos/trace-score.ts:82',
    sql: 'SELECT * FROM trace_scores WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'read-back of the row TraceScoreRepo.record just inserted under a generated id; caller AutoEvaluator.run is reached after findByIdInOrg (trace-service.ts:128)',
  },
  {
    at: 'src/repos/trace.ts:208',
    sql: 'UPDATE trace_runs SET execution_id = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'attachExecution is called by execution-service.ts:373 with a trace run the service itself started for the job\'s org',
  },
  {
    at: 'src/repos/trace.ts:223',
    sql: 'UPDATE trace_runs SET end_time = ?, status = ?, total_tokens = ?, total_cost_usd = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'finalize is only called on trace runs the caller just created via startRun (execution-service.ts:347, durable-execution-service.ts:696, goal-evolver.ts:579)',
  },
  {
    at: 'src/repos/trace.ts:265',
    sql: 'SELECT * FROM trace_spans WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'read-back of the span addSpan just inserted; the traceRunId comes from server-created runs (executor.ts:1617, metrics-hooks.ts:82)',
  },
  {
    at: 'src/repos/trace.ts:291',
    sql: 'UPDATE trace_spans SET status = COALESCE(?, status), end_time = COALESCE(?, end_time), model = COALESCE(?, model), prompt_tokens = COALESCE(?, prompt_tokens), completion_tokens = COALESCE(?, completion_tokens), total_tokens = COALESCE(?, total_tokens), cost_usd = COALESCE(?, cost_usd), output_text = COALESCE(?, output_text) WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'finishSpan receives span ids from addSpan/findSpansByRun on a server-created run (executor.ts:1636, metrics-hooks.ts:104)',
  },
  {
    at: 'src/repos/trace.ts:317',
    sql: 'SELECT * FROM trace_runs WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'TraceRepo.findById: startRun read-back of a generated id (trace.ts:205) and AutoEvaluator.run, whose request path checks findByIdInOrg first (trace-service.ts:122)',
  },
  {
    at: 'src/repos/trace.ts:469',
    sql: 'SELECT COUNT(*) AS c FROM trace_runs tr WHERE ${conds.join(\' AND \')}',
    basis: 'caller-scoped',
    reason: 'listByOrg builds WHERE from conds whose first entry is always tr.organization_id = ? (trace.ts:442); its page reuses the same WHERE',
  },
  {
    at: 'src/repos/user-quota.ts:94',
    sql: 'SELECT * FROM user_quotas WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'findById: create() read-back, and PATCH/DELETE /api/admin/user-quotas/:id, which assertOrgScope on the stored row\'s org (routes/user-quotas.ts:60-62,71-73)',
  },
  {
    at: 'src/repos/user-quota.ts:155',
    sql: 'DELETE FROM user_quota_reservations WHERE execution_job_id = ?',
    basis: 'caller-scoped',
    reason: 'inside reserveForJob, called with the job.id and job.organizationId of a job the caller holds: the durable worker\'s claimed job, or a manifest run inside its own enqueue transaction (durable-execution-service.ts:662,906)',
  },
  {
    at: 'src/repos/user-quota.ts:182',
    sql: 'DELETE FROM user_quota_reservations WHERE execution_job_id = ?',
    basis: 'caller-scoped',
    reason: 'releaseForJob is only called by the worker with its own job.id (durable-execution-service.ts:629,762,783)',
  },
  {
    at: 'src/repos/user-quota.ts:271',
    sql: 'UPDATE user_quotas SET label = ?, daily_runs = ?, daily_tokens = ?, daily_cost_micros = ?, run_cap_percent = ?, enabled = ?, updated_at = ? WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'update() is only reached after assertOrgScope on the stored row\'s org (routes/user-quotas.ts:62-63)',
  },
  {
    at: 'src/repos/user-quota.ts:237',
    sql: 'DELETE FROM user_quotas WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'delete() is only reached after assertOrgScope on the stored row\'s org (routes/user-quotas.ts:73-74)',
  },
  {
    at: 'src/repos/vault.ts:199',
    sql: 'UPDATE vault_secrets SET ciphertext = ?, fingerprint = ?, rotated_at = ${SQL_NOW} WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'inside set(); the id comes from SELECT id ... WHERE organization_id = ? AND name = ? just before (vault.ts:191-200)',
  },
  {
    at: 'src/repos/vault.ts:260',
    sql: 'UPDATE vault_secrets SET rotated_at = ${SQL_NOW}',
    basis: 'cross-org-by-design',
    reason: 'platform-wide key rotation, reached only from POST /api/vault/keys/rotate (OPERATOR in the access matrix, assertPlatformOperator; routes/vault.ts:164-173)',
  },
  {
    at: 'src/repos/vault.ts:302',
    sql: 'SELECT COUNT(DISTINCT organization_id) AS organizations FROM vault_secrets WHERE fingerprint = ?',
    basis: 'cross-org-by-design',
    reason: 'counts distinct orgs during the operator-only key rotation (routes/vault.ts:173); only a number reaches the operator\'s audit entry',
  },
  {
    at: 'src/repos/vault.ts:327',
    sql: 'SELECT id, ciphertext, fingerprint FROM vault_secrets',
    basis: 'cross-org-by-design',
    reason: 'reencryptAllFromKey is only called from the operator-only rotateActiveKey (vault.ts:296; routes/vault.ts:164-173)',
  },
  {
    at: 'src/repos/vault.ts:329',
    sql: 'UPDATE vault_secrets SET ciphertext = ?, fingerprint = ?, rotated_at = ${SQL_NOW} WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'rewrites ciphertext during the operator-only re-encrypt (routes/vault.ts:173); ids come from the internal full scan',
  },
  {
    at: 'src/repos/vault.ts:459',
    sql: "SELECT id, json_extract(input_json, ?) AS sealed FROM execution_jobs WHERE kind = 'model-task' AND json_type(input_json, ?) = 'text' AND substr(json_extract(input_json, ?), 1, ?) = ?",
    basis: 'cross-org-by-design',
    reason: 'startup migration: VaultRepo.secureKeyring (called once from src/index.ts before serving) re-seals values the retired development key sealed; nothing is returned to a tenant',
  },
  {
    at: 'src/repos/vault.ts:462',
    sql: 'UPDATE execution_jobs SET input_json = json_set(input_json, ?, ?) WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'startup migration re-sealing a development-key value in place; ids come from the scan just before (vault.ts:459)',
  },
  {
    at: 'src/repos/vault.ts:472',
    sql: "SELECT rowid AS id, json_extract(metadata, ?) AS sealed FROM execution_checkpoints WHERE json_type(metadata, ?) = 'text' AND substr(json_extract(metadata, ?), 1, ?) = ?",
    basis: 'cross-org-by-design',
    reason: 'startup migration: VaultRepo.secureKeyring re-seals tool calls the retired development key sealed; nothing is returned to a tenant',
  },
  {
    at: 'src/repos/vault.ts:475',
    sql: 'UPDATE execution_checkpoints SET metadata = json_set(metadata, ?, ?) WHERE rowid = ?',
    basis: 'cross-org-by-design',
    reason: 'startup migration re-sealing a development-key value in place; rowids come from the scan just before (vault.ts:472)',
  },
  {
    at: 'src/repos/workspace.ts:19',
    sql: 'SELECT org_id FROM workspaces WHERE id = ?',
    basis: 'cross-org-by-design',
    reason: 'findOrganizationId resolves a due schedule\'s org for background schedule handlers (release-schedules.ts:32, self-evolve-schedule.ts:28); not request-driven',
  },
  {
    at: 'src/scheduler/retention-sweeper.ts:165',
    sql: 'UPDATE eval_runs SET results_purged_at = ? WHERE results_purged_at IS NULL AND EXISTS (SELECT 1 FROM eval_results res WHERE res.run_id = eval_runs.id) AND EXISTS (SELECT 1 FROM eval_runs er JOIN releases r ON r.id = er.release_id JOIN capabilities c ON c.id = r.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE er.id = eval_runs.id AND ${sweepableRun(\'er\')})',
    basis: 'caller-scoped',
    reason: 'sweepableRun binds w.org_id = ? to the org being swept (retention-sweeper.ts:33), from the scheduler or POST /api/orgs/:id/retention/sweep after assertOrgScope + admin',
  },
  {
    at: 'src/scheduler/retention-sweeper.ts:173',
    sql: 'DELETE FROM eval_results WHERE EXISTS (SELECT 1 FROM eval_runs er JOIN releases r ON r.id = er.release_id JOIN capabilities c ON c.id = r.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE er.id = eval_results.run_id AND ${sweepableRun(\'er\')})',
    basis: 'caller-scoped',
    reason: 'same org-bound sweepableRun as the eval_runs purge (retention-sweeper.ts:33); manual path guarded by assertOrgScope + adminOnly (routes/retention.ts:80-83)',
  },
  {
    at: 'src/scheduler/retention-sweeper.ts:183',
    sql: 'UPDATE eval_suite_runs SET results_purged_at = ? WHERE results_purged_at IS NULL AND EXISTS (SELECT 1 FROM eval_suite_trial_results t WHERE t.run_id = eval_suite_runs.id) AND EXISTS (SELECT 1 FROM eval_suite_runs sr JOIN eval_suites es ON es.id = sr.suite_id JOIN capabilities c ON c.id = es.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE sr.id = eval_suite_runs.id AND ${sweepableRun(\'sr\')})',
    basis: 'caller-scoped',
    reason: 'same org-bound sweepableRun, joined through eval_suites (retention-sweeper.ts:183); scheduler or org-scoped admin sweep route',
  },
  {
    at: 'src/scheduler/retention-sweeper.ts:191',
    sql: 'DELETE FROM eval_suite_trial_results WHERE EXISTS (SELECT 1 FROM eval_suite_runs sr JOIN eval_suites es ON es.id = sr.suite_id JOIN capabilities c ON c.id = es.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE sr.id = eval_suite_trial_results.run_id AND ${sweepableRun(\'sr\')})',
    basis: 'caller-scoped',
    reason: 'same org-bound sweepableRun; scheduler or org-scoped admin sweep route (routes/retention.ts:86)',
  },
  {
    at: 'src/scheduler/retention-sweeper.ts:201',
    sql: 'DELETE FROM eval_suite_run_supplied_trials WHERE EXISTS (SELECT 1 FROM eval_suite_runs sr JOIN eval_suites es ON es.id = sr.suite_id JOIN capabilities c ON c.id = es.capability_id JOIN projects p ON p.id = c.project_id JOIN workspaces w ON w.id = p.workspace_id WHERE sr.id = eval_suite_run_supplied_trials.run_id AND ${sweepableRun(\'sr\')})',
    basis: 'caller-scoped',
    reason: 'same org-bound sweepableRun; scheduler or org-scoped admin sweep route (routes/retention.ts:86)',
  },
  {
    at: 'src/repos/org.ts:30',
    sql: 'SELECT COUNT(*) as count FROM orgs',
    basis: 'caller-scoped',
    reason: 'Only GET /api/orgs (routes/org-team.ts:73) for the System principal, which exists only when auth is disabled (middleware/auth.ts:149-153); members get findManyForIds of their own orgs',
  },
  {
    at: 'src/repos/org.ts:31',
    sql: 'SELECT * FROM orgs LIMIT ? OFFSET ?',
    basis: 'caller-scoped',
    reason: 'Only GET /api/orgs (routes/org-team.ts:73) for the System principal, which exists only when auth is disabled (middleware/auth.ts:149-153); members get findManyForIds of their own orgs',
  },
  {
    at: 'src/repos/schedule.ts:134',
    sql: 'DELETE FROM schedules WHERE id = ?',
    basis: 'caller-scoped',
    reason: 'ScheduleService.delete (application/schedule-service.ts:48) is only reached from DELETE /api/schedules/:id after scope.findByIdInOrg returns the row (routes/schedule.ts:96-97)',
  },  {
    at: 'src/repos/precondition.ts:209',
    sql: 'SELECT id, name, command FROM preconditions WHERE argv IS NULL',
    basis: 'cross-org-by-design',
    reason: 'PreconditionRepo.convertLegacyCommands is called once at startup (index.ts, after migrations) to split every pre-migration-134 command line into an argv across the install; it returns only counts and ids to the startup log, never to a tenant',
  },
  {
    at: 'src/repos/precondition.ts:210',
    sql: 'UPDATE preconditions SET argv = ? WHERE id = ? AND argv IS NULL',
    basis: 'cross-org-by-design',
    reason: 'PreconditionRepo.convertLegacyCommands is called once at startup (index.ts, after migrations) to split every pre-migration-134 command line into an argv across the install; it returns only counts and ids to the startup log, never to a tenant; the id comes from the SELECT of the same transaction',
  },
  {
    at: 'src/repos/precondition.ts:212',
    sql: "UPDATE preconditions SET argv = '[]', enabled = 0, last_outcome = 'refused', last_checked_at = ?, last_detail = ?, last_exit_code = NULL, last_duration_ms = NULL WHERE id = ? AND argv IS NULL",
    basis: 'cross-org-by-design',
    reason: 'PreconditionRepo.convertLegacyCommands is called once at startup (index.ts, after migrations) to split every pre-migration-134 command line into an argv across the install; it returns only counts and ids to the startup log, never to a tenant; the id comes from the SELECT of the same transaction',
  },
];

/**
 * Known cross-tenant holes. Each stays here, outside the allowlist, until a fix scopes the
 * statement; the suite then fails on the entry so it is removed.
 */
export const KNOWN_UNSCOPED_FINDINGS: readonly UnscopedFinding[] = [

];
