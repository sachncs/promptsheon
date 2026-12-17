import type { OrgRole } from '@promptsheon/shared';

/**
 * Who may call one route. The access gate enforces it on every request, ahead
 * of the route's own checks, and the server refuses to start with a route
 * missing from {@link ACCESS_MATRIX}.
 *
 * - `public`: anyone, with no credential.
 * - `credential`: a caller holding a secret other than an API key, which the
 *   route verifies itself (a SCIM token, a webhook signature, ...).
 * - `onboarding`: open until the install has an admin, then platform
 *   operators only; the bootstrap routes decide which applies.
 * - `signedIn`: any authenticated caller, whatever their organization role.
 * - `operator`: a platform operator, for state shared by every organization.
 * - `members`: a member of the caller's organization holding one of `roles`.
 */
export type RouteAccess =
  | { readonly kind: 'public' }
  | { readonly kind: 'credential'; readonly credential: string }
  | { readonly kind: 'onboarding' }
  | { readonly kind: 'signedIn' }
  | { readonly kind: 'operator' }
  | { readonly kind: 'members'; readonly roles: readonly OrgRole[] };

const PUBLIC: RouteAccess = { kind: 'public' };
const ONBOARDING: RouteAccess = { kind: 'onboarding' };
const SIGNED_IN: RouteAccess = { kind: 'signedIn' };
const OPERATOR: RouteAccess = { kind: 'operator' };

function credential(name: string): RouteAccess {
  return { kind: 'credential', credential: name };
}

function members(...roles: OrgRole[]): RouteAccess {
  return { kind: 'members', roles };
}

/** Every member: reading organization content, and calls that only compute an answer. */
const READERS = members('viewer', 'editor', 'approver', 'admin');
/** Members who change organization content. */
const CONTRIBUTORS = members('editor', 'approver', 'admin');
/**
 * Authoring kept apart from deciding: approvers decide on what editors
 * author, so routes whose result an approver later judges leave them out.
 */
const AUTHORS = members('editor', 'admin');
/** The checker side of maker-checker: approving, publishing, signing, releasing, budgets. */
const APPROVERS = members('approver', 'admin');
/** Organization administration: members, keys, secrets, retention, audit details. */
const ADMINS = members('admin');

/**
 * The access every route requires, keyed `METHOD /registered/pattern`. A new
 * route must be added here before the server will start; choose its access
 * by what the route does, not by what its handler happens to check.
 */
export const ACCESS_MATRIX: Readonly<Record<string, RouteAccess>> = {
  // @fastify/cors: browsers send preflight requests without credentials.
  'OPTIONS *': PUBLIC,
  // access-requests.ts
  'GET /api/access-requests': READERS,
  // agent-memory.ts
  'GET /api/workspaces/:workspaceId/agent-specifications/:hash/memories': ADMINS,
  'DELETE /api/workspaces/:workspaceId/agent-specifications/:hash/memories/:memoryId': ADMINS,
  // agent-specification.ts
  'POST /api/workspaces/:workspaceId/agent-specifications/validate': READERS,
  'POST /api/workspaces/:workspaceId/agent-specifications': CONTRIBUTORS,
  'GET /api/workspaces/:workspaceId/agent-specifications': READERS,
  'POST /api/workspaces/:workspaceId/agent-specifications/diff': READERS,
  'GET /api/workspaces/:workspaceId/agent-specifications/:hash': READERS,
  'GET /api/workspaces/:workspaceId/agent-specifications/:hash/lineage': READERS,
  'POST /api/workspaces/:workspaceId/agent-specifications/:hash/publish': APPROVERS,
  // alert.ts
  'GET /api/alert-rules': READERS,
  'GET /api/alert-rules/:id': READERS,
  'POST /api/alert-rules': CONTRIBUTORS,
  'PUT /api/alert-rules/:id': CONTRIBUTORS,
  'DELETE /api/alert-rules/:id': CONTRIBUTORS,
  'GET /api/alerts': READERS,
  'PUT /api/alerts/:id/acknowledge': CONTRIBUTORS,
  // analytics.ts
  'GET /api/analytics/users/:userId': READERS,
  'GET /api/analytics/leaderboard': ADMINS,
  'GET /api/analytics/org-totals': ADMINS,
  'GET /api/analytics/prompt-cache': READERS,
  // api-keys.ts
  'GET /api/api-keys': ADMINS,
  'POST /api/api-keys': ADMINS,
  'DELETE /api/api-keys/:id': ADMINS,
  // approval.ts
  'GET /api/approvals/pending': READERS,
  'GET /api/approvals': READERS,
  'POST /api/releases/:releaseId/approvals': APPROVERS,
  // audit-report.ts
  'GET /api/audit/report': READERS,
  // audit.ts
  'GET /api/audit': READERS,
  'GET /api/audit/verify': PUBLIC,
  'GET /api/audit/state': PUBLIC,
  'POST /api/audit/ingest': credential("audit replica ingest token"),
  'GET /api/audit/replication-state': credential("audit replica ingest token"),
  // auth-session.ts
  'POST /api/auth/session': SIGNED_IN,
  'DELETE /api/auth/logout': PUBLIC,
  // autonomy.ts
  'GET /api/autonomy': READERS,
  'PUT /api/autonomy': ADMINS,
  'POST /api/autonomy/halt': ADMINS,
  'POST /api/autonomy/resume': ADMINS,
  'GET /api/decisions': READERS,
  // bootstrap.ts
  'GET /api/bootstrap/status': PUBLIC,
  'GET /api/bootstrap/admin': ONBOARDING,
  'POST /api/bootstrap/admin': ONBOARDING,
  'POST /api/bootstrap/validate-llm': ONBOARDING,
  'POST /api/bootstrap/llm': ONBOARDING,
  // budget.ts
  'GET /api/admin/budgets': APPROVERS,
  'POST /api/admin/budgets': APPROVERS,
  'PATCH /api/admin/budgets/:id': APPROVERS,
  'DELETE /api/admin/budgets/:id': APPROVERS,
  'GET /api/admin/cost-forecast': APPROVERS,
  // capability.ts
  'GET /api/capabilities': READERS,
  'GET /api/capabilities/:id': READERS,
  'POST /api/capabilities': CONTRIBUTORS,
  'PUT /api/capabilities/:id': CONTRIBUTORS,
  'DELETE /api/capabilities/:id': CONTRIBUTORS,
  // capability-binding.ts: binding decides which reviewed file drives an agent, so only checkers change it.
  'GET /api/capabilities/:id/repo-binding': READERS,
  'PUT /api/capabilities/:id/repo-binding': APPROVERS,
  'DELETE /api/capabilities/:id/repo-binding': APPROVERS,
  'GET /api/repos/:id/capability-bindings': READERS,
  // case-proposals.ts
  'GET /api/datasets/:datasetId/proposals': READERS,
  'POST /api/datasets/:datasetId/proposals/:proposalId/decision': AUTHORS,
  // chaos.ts
  'POST /api/admin/chaos/inject': ADMINS,
  'POST /api/admin/chaos/clear': ADMINS,
  'GET /api/admin/chaos/list': ADMINS,
  // commits.ts
  'POST /api/repos/:id/commits': CONTRIBUTORS,
  'GET /api/commits/:oid': READERS,
  'GET /api/repos/:id/commits': READERS,
  // compiler.ts
  'POST /api/compiler/compile': CONTRIBUTORS,
  'POST /api/compiler/decompile': CONTRIBUTORS,
  // contents.ts
  'GET /api/repos/:id/contents': READERS,
  'GET /api/repos/:id/contents/*': READERS,
  'PUT /api/repos/:id/contents/*': CONTRIBUTORS,
  'DELETE /api/repos/:id/contents/*': CONTRIBUTORS,
  // dataset.ts
  'GET /api/datasets': READERS,
  'GET /api/datasets/:id': READERS,
  'POST /api/datasets': CONTRIBUTORS,
  'DELETE /api/datasets/:id': CONTRIBUTORS,
  'GET /api/datasets/:id/cases': READERS,
  'POST /api/datasets/:id/cases': CONTRIBUTORS,
  'PUT /api/datasets/:datasetId/cases/:caseId': CONTRIBUTORS,
  'DELETE /api/datasets/:datasetId/cases/:caseId': CONTRIBUTORS,
  // eval-suite.ts
  'GET /api/eval-suites': READERS,
  'POST /api/eval-suites': CONTRIBUTORS,
  'GET /api/eval-suites/:id/runs': READERS,
  'GET /api/eval-suites/:id/runs/:runId': READERS,
  'GET /api/eval-suites/:id': READERS,
  'POST /api/eval-suites/:id/run': CONTRIBUTORS,
  'POST /api/eval-suites/:id/execute': AUTHORS,
  'PUT /api/eval-suites/:id/datasets': CONTRIBUTORS,
  // Executes the capability's release on the suite's datasets, spending as a release evaluation does.
  'POST /api/eval-suites/:id/evaluate': AUTHORS,
  'POST /api/eval-suites/:id/runs/:runId/cancel': CONTRIBUTORS,
  'POST /api/eval-suites/:id/runs/:runId/resume': AUTHORS,
  'POST /api/repos/:id/eval-gate': CONTRIBUTORS,
  'GET /api/human-review': READERS,
  'POST /api/human-review/:id/decide': CONTRIBUTORS,
  'GET /api/eval-suites/:id/calibration': READERS,
  'POST /api/eval-suites/:id/runs/:runId/label-sample': CONTRIBUTORS,
  'POST /api/eval/calibrate': READERS,
  // eval.ts
  'GET /api/eval-runs': READERS,
  'GET /api/eval-runs/:id': READERS,
  'POST /api/eval-runs': CONTRIBUTORS,
  'GET /api/eval-runs/:id/results': READERS,
  'POST /api/eval/run': CONTRIBUTORS,
  'POST /api/eval-runs/:id/resume': CONTRIBUTORS,
  'POST /api/eval-runs/:id/cancel': CONTRIBUTORS,
  'GET /api/eval/evaluators': READERS,
  'POST /api/eval/score': CONTRIBUTORS,
  // evidence.ts
  'GET /api/evidence': ADMINS,
  'GET /api/evidence/export': ADMINS,
  'GET /api/evidence/signing-key': SIGNED_IN,
  'GET /api/evidence/signing-keys': SIGNED_IN,
  'GET /api/traces/:id/evidence': ADMINS,
  // execution-jobs.ts
  'POST /api/workspaces/:workspaceId/execution-jobs': CONTRIBUTORS,
  'GET /api/execution-jobs/metrics': READERS,
  'GET /api/workspaces/:workspaceId/execution-jobs/:id': READERS,
  'GET /api/workspaces/:workspaceId/execution-jobs/:id/attempts': READERS,
  'POST /api/workspaces/:workspaceId/execution-jobs/:id/resume': CONTRIBUTORS,
  'POST /api/workspaces/:workspaceId/execution-jobs/:id/cancel': CONTRIBUTORS,
  // execution.ts
  'GET /api/executions': READERS,
  'GET /api/executions/:id': READERS,
  'GET /api/executions/:id/events': READERS,
  'POST /api/executions': CONTRIBUTORS,
  'GET /api/executions/latest-run': READERS,
  'GET /api/executions/:id/run': READERS,
  'POST /api/executions/:id/cancel': CONTRIBUTORS,
  'POST /api/executions/:id/replay': CONTRIBUTORS,
  'GET /api/executions/:id/replays/latest': READERS,
  'GET /api/executions/:id/replays': READERS,
  // experiment.ts
  'GET /api/releases/:id/experiments': READERS,
  'GET /api/releases/:id/experiments/summary': READERS,
  'POST /api/releases/:id/experiments': CONTRIBUTORS,
  'POST /api/experiments/:variantId/assignments': CONTRIBUTORS,
  // feature-flag.ts
  'GET /api/feature-flags': OPERATOR,
  'PUT /api/feature-flags/:name': OPERATOR,
  'DELETE /api/feature-flags/:name': OPERATOR,
  // goal-evolve.ts
  'POST /api/manifests/:hash/evolve': AUTHORS,
  'GET /api/manifests/:hash/evolutions/latest': READERS,
  'GET /api/manifests/:hash/evolutions/:jobId': READERS,
  'POST /api/manifests/:hash/evolutions/:jobId/cancel': CONTRIBUTORS,
  // goals.ts
  'GET /api/goals': READERS,
  'GET /api/goals/:hash': READERS,
  // health.ts
  'GET /api/health': PUBLIC,
  'GET /api/admin/schema': ADMINS,
  'GET /api/ready': PUBLIC,
  // idea.ts
  'POST /api/ideas/plan': CONTRIBUTORS,
  // identity.ts
  'POST /api/identity/keys': ADMINS,
  'POST /api/identity/svid': ADMINS,
  'DELETE /api/identity/:id': ADMINS,
  // inbox.ts
  'GET /api/inbox': READERS,
  'POST /api/inbox/runs/:id/:decision': CONTRIBUTORS,
  'POST /api/inbox/findings/:id/acknowledge': CONTRIBUTORS,
  // incident.ts
  'GET /api/incidents': READERS,
  'POST /api/incidents/propose': CONTRIBUTORS,
  'POST /api/incidents/:id/decide': CONTRIBUTORS,
  // intent.ts
  'POST /api/intents/:id/architect': AUTHORS,
  'GET /api/intents/:id/architect': READERS,
  'GET /api/intents/:id/architect/:jobId': READERS,
  'POST /api/intents/:id/architect/:jobId/cancel': AUTHORS,
  'POST /api/intents/:id/outcomes': AUTHORS,
  'GET /api/intents/:id/outcomes/latest': READERS,
  'GET /api/intents/:id/outcomes/:jobId': READERS,
  'POST /api/intents/:id/outcomes/:jobId/cancel': AUTHORS,
  'GET /api/intents': READERS,
  'POST /api/intents': AUTHORS,
  'GET /api/intents/:id': READERS,
  'GET /api/intents/:id/versions': READERS,
  'POST /api/intents/:id/answers': AUTHORS,
  'POST /api/intents/:id/examples/:exampleId': AUTHORS,
  'POST /api/intents/:id/confirm': AUTHORS,
  'POST /api/intents/:id/plan': AUTHORS,
  'GET /api/intents/:id/plan': READERS,
  'POST /api/intents/:id/builds': AUTHORS,
  'GET /api/intents/:id/builds': READERS,
  'POST /api/intents/:id/grants/:grantId': APPROVERS,
  // knowledge.ts
  'GET /api/knowledge/concepts': READERS,
  'GET /api/knowledge/concept': READERS,
  'PUT /api/knowledge/concept': CONTRIBUTORS,
  'POST /api/knowledge/concept/verify': ADMINS,
  'POST /api/knowledge/concept/deprecate': ADMINS,
  'GET /api/knowledge/search': READERS,
  'GET /api/knowledge/browse': READERS,
  'GET /api/knowledge/log': READERS,
  'POST /api/knowledge/curate': CONTRIBUTORS,
  'GET /api/knowledge/bundle': READERS,
  'POST /api/knowledge/bundle': ADMINS,
  'POST /api/knowledge/retrieve': CONTRIBUTORS,
  'POST /api/knowledge/answer': CONTRIBUTORS,
  'POST /api/knowledge/contextualize': ADMINS,
  'POST /api/knowledge/retrieval-evaluations': ADMINS,
  'POST /api/knowledge/retrieval-benchmarks': ADMINS,
  // manifest-approval.ts
  'POST /api/manifests/:hash/approve': APPROVERS,
  'POST /api/manifests/:hash/reject': APPROVERS,
  'GET /api/manifests/:hash/approvals': READERS,
  // manifest-hash.ts
  'POST /api/manifests': CONTRIBUTORS,
  'GET /api/manifests/:hash': READERS,
  'POST /api/manifests/validate': READERS,
  // model-tasks.ts
  'GET /api/model-tasks/latest': READERS,
  'GET /api/model-tasks/:jobId': READERS,
  'POST /api/model-tasks/:jobId/cancel': CONTRIBUTORS,
  // mr.ts
  'GET /api/repos/:id/merge-requests': READERS,
  'GET /api/merge-requests/:id': READERS,
  'GET /api/merge-requests/:id/diff': READERS,
  'GET /api/merge-requests/:id/capability-sync': READERS,
  'POST /api/repos/:id/merge-requests': CONTRIBUTORS,
  'POST /api/merge-requests/:id/decisions': CONTRIBUTORS,
  'POST /api/merge-requests/:id/comments': CONTRIBUTORS,
  'POST /api/merge-requests/:id/merge': CONTRIBUTORS,
  'POST /api/merge-requests/:id/close': CONTRIBUTORS,
  // mutation-proposals.ts
  'GET /api/mutation-proposals': READERS,
  'POST /api/mutation-proposals': AUTHORS,
  'GET /api/mutation-proposals/:id': READERS,
  'POST /api/mutation-proposals/:id/validate': AUTHORS,
  'POST /api/mutation-proposals/:id/evaluation': AUTHORS,
  'POST /api/mutation-proposals/:id/decision': APPROVERS,
  'POST /api/mutation-proposals/:id/promote': APPROVERS,
  // openai-gateway.ts
  'POST /v1/chat/completions': CONTRIBUTORS,
  'GET /v1/models': READERS,
  // openapi (index.ts)
  'GET /api/openapi.json': PUBLIC,
  // org-settings.ts
  'GET /api/orgs/:id/settings': READERS,
  'PATCH /api/orgs/:id/settings': ADMINS,
  // org-team.ts
  'GET /api/orgs': READERS,
  'POST /api/orgs': OPERATOR,
  'GET /api/orgs/:id': READERS,
  'PUT /api/orgs/:id': ADMINS,
  'GET /api/orgs/:id/members': READERS,
  'POST /api/orgs/:id/members': ADMINS,
  'DELETE /api/orgs/:orgId/members/:userId': ADMINS,
  'GET /api/orgs/:id/teams': READERS,
  'POST /api/orgs/:id/teams': APPROVERS,
  // permissions.ts
  'POST /api/permissions/simulate': READERS,
  // playground.ts
  'POST /api/playground/complete': CONTRIBUTORS,
  'POST /api/playground/sweep': CONTRIBUTORS,
  // precondition.ts
  'GET /api/preconditions': READERS,
  'GET /api/preconditions/:id': READERS,
  // A precondition is a program the server runs before every invocation of its capability.
  'POST /api/preconditions': ADMINS,
  'PUT /api/preconditions/:id': ADMINS,
  'DELETE /api/preconditions/:id': ADMINS,
  // provider-status.ts: the install's model provider serves every organization; a test spends money.
  'GET /api/provider/status': OPERATOR,
  'POST /api/provider/test': OPERATOR,
  // project.ts
  'GET /api/projects': READERS,
  'GET /api/projects/:id': READERS,
  'POST /api/projects': CONTRIBUTORS,
  'PUT /api/projects/:id': CONTRIBUTORS,
  'DELETE /api/projects/:id': CONTRIBUTORS,
  // red-team.ts
  'GET /api/red-team/attacks': READERS,
  'POST /api/red-team/attacks/import': ADMINS,
  'DELETE /api/red-team/attacks/:id': ADMINS,
  'POST /api/red-team/campaigns': ADMINS,
  'GET /api/red-team/campaigns': READERS,
  'GET /api/red-team/campaigns/:id': READERS,
  'POST /api/red-team/campaigns/:id/cancel': ADMINS,
  // redteam.ts
  'GET /api/redteam/packs': READERS,
  'GET /api/redteam/packs/:id/cases': READERS,
  'GET /api/redteam/seeds': READERS,
  'POST /api/redteam/runs': CONTRIBUTORS,
  'POST /api/redteam/install-seeds': OPERATOR,
  // release.ts
  'GET /api/releases': READERS,
  'GET /api/releases/:id': READERS,
  'GET /api/releases/:id/transitions': READERS,
  'GET /api/releases/:id/promotion-checks': READERS,
  'GET /api/releases/:id/signing-payload': READERS,
  'POST /api/releases': CONTRIBUTORS,
  'POST /api/releases/:id/transition': APPROVERS,
  'POST /api/releases/:id/sign': APPROVERS,
  'PUT /api/releases/:id/overlay': CONTRIBUTORS,
  'GET /api/releases/:id/overlay': READERS,
  'PUT /api/releases/:id/canary-rule': APPROVERS,
  'PUT /api/releases/:id/canary': APPROVERS,
  'GET /api/releases/:id/rollback-target': READERS,
  'POST /api/releases/:id/rollback': APPROVERS,
  'POST /api/releases/:id/evaluate': AUTHORS,
  'POST /api/releases/:id/auto-rollback': APPROVERS,
  'GET /api/releases/:id/canary-live': READERS,
  // repo.ts
  'GET /api/repos': READERS,
  'GET /api/repos/:id': READERS,
  'POST /api/repos': CONTRIBUTORS,
  'PATCH /api/repos/:id': ADMINS,
  'GET /api/repos/:id/branches': READERS,
  'POST /api/repos/:id/branches': CONTRIBUTORS,
  'DELETE /api/repos/:id/branches/:name': CONTRIBUTORS,
  'GET /api/repos/:id/tags': READERS,
  'POST /api/repos/:id/tags': CONTRIBUTORS,
  'DELETE /api/repos/:id/tags/:name': CONTRIBUTORS,
  // retention.ts
  'GET /api/orgs/:id/retention': ADMINS,
  'PUT /api/orgs/:id/retention': ADMINS,
  'POST /api/orgs/:id/retention/sweep': ADMINS,
  // run-context.ts
  'GET /api/executions/:id/context': READERS,
  // schedule.ts
  'GET /api/schedules': READERS,
  'GET /api/schedules/:id': READERS,
  'POST /api/schedules': CONTRIBUTORS,
  'PUT /api/schedules/:id': CONTRIBUTORS,
  'DELETE /api/schedules/:id': CONTRIBUTORS,
  // security.ts
  'POST /api/security/scan': CONTRIBUTORS,
  'POST /api/security/scan-and-save': CONTRIBUTORS,
  'GET /api/security/scans': READERS,
  'GET /api/security/scans/summary': READERS,
  // self-evolve.ts
  'POST /api/self-evolve/run': AUTHORS,
  'GET /api/self-evolve/:capabilityId/state': READERS,
  'GET /api/capabilities/:capabilityId/self-evolve': READERS,
  'GET /api/capabilities/:capabilityId/self-evolve/cycles': READERS,
  'POST /api/capabilities/:capabilityId/self-evolve/run': AUTHORS,
  'POST /api/capabilities/:capabilityId/self-evolve/cycles/:cycleId/cancel': CONTRIBUTORS,
  // sessions.ts
  'POST /api/sessions': CONTRIBUTORS,
  'GET /api/sessions/:id': READERS,
  'POST /api/sessions/:id/messages': CONTRIBUTORS,
  'DELETE /api/sessions/:id': CONTRIBUTORS,
  // settings.ts
  'GET /api/settings': OPERATOR,
  'GET /api/settings/:key': OPERATOR,
  'PUT /api/settings/:key': OPERATOR,
  // signing.ts
  'GET /api/orgs/:id/signing-keys': READERS,
  'POST /api/orgs/:id/signing-keys': ADMINS,
  'DELETE /api/orgs/:id/signing-keys/:keyId': ADMINS,
  'POST /api/commits/:oid/sign': APPROVERS,
  'GET /api/commits/:oid/verify': READERS,
  // snapshots.ts
  'POST /api/snapshots': CONTRIBUTORS,
  'GET /api/snapshots': READERS,
  'POST /api/snapshots/:id/restore': CONTRIBUTORS,
  // sse.ts
  'GET /api/events/:channel': READERS,
  // team.ts
  'GET /api/teams': READERS,
  'POST /api/teams': ADMINS,
  'POST /api/teams/:id/members': ADMINS,
  'DELETE /api/teams/:teamId/members/:userId': ADMINS,
  'POST /api/auth/oidc/config': ADMINS,
  'GET /api/auth/oidc/config': ADMINS,
  'GET /api/scim/v2/Users': credential("SCIM bearer token"),
  'POST /api/scim/v2/Users': credential("SCIM bearer token"),
  'PATCH /api/scim/v2/Users/:id': credential("SCIM bearer token"),
  'DELETE /api/scim/v2/Users/:id': credential("SCIM bearer token"),
  // trace-score.ts
  'GET /api/traces/:id/scores': ADMINS,
  'POST /api/traces/:id/auto-eval': CONTRIBUTORS,
  'GET /api/scores/summary': ADMINS,
  // trace.ts
  'GET /api/traces/rollup': ADMINS,
  'GET /api/traces/summary': ADMINS,
  'GET /api/traces/prompt-risk': ADMINS,
  'GET /api/traces': ADMINS,
  'GET /api/traces/:id': ADMINS,
  // user-quotas.ts
  'GET /api/admin/user-quotas': ADMINS,
  'POST /api/admin/user-quotas': ADMINS,
  'PATCH /api/admin/user-quotas/:id': ADMINS,
  'DELETE /api/admin/user-quotas/:id': ADMINS,
  // users.ts
  'GET /api/users': ADMINS,
  'GET /api/users/me': READERS,
  'GET /api/users/:id': ADMINS,
  'POST /api/users': ADMINS,
  'PUT /api/users/:id/role': ADMINS,
  // vault.ts
  'GET /api/vault/secrets': ADMINS,
  'POST /api/vault/secrets': ADMINS,
  'GET /api/vault/keys': OPERATOR,
  'POST /api/vault/keys/rotate': OPERATOR,
  'POST /api/orgs/:id/export': ADMINS,
  'POST /api/orgs/:id/purge': ADMINS,
  'GET /api/analytics/cost': APPROVERS,
  'GET /api/search': READERS,
  // version.ts
  'GET /api/capability-versions': READERS,
  'GET /api/capability-versions/:id': READERS,
  'GET /api/capability-versions/:versionId/manifest': READERS,
  'POST /api/capability-versions': CONTRIBUTORS,
  'DELETE /api/capability-versions/:id': CONTRIBUTORS,
  // webhooks-crud.ts
  'GET /api/webhooks': ADMINS,
  'POST /api/webhooks': ADMINS,
  'PUT /api/webhooks/:id': ADMINS,
  'DELETE /api/webhooks/:id': ADMINS,
  // webhooks-incoming.ts
  'GET /api/incoming-webhooks': ADMINS,
  'POST /api/incoming-webhooks': ADMINS,
  'PUT /api/incoming-webhooks/:id': ADMINS,
  'DELETE /api/incoming-webhooks/:id': ADMINS,
  'POST /api/incoming-webhooks/:id/rotate-secret': ADMINS,
  'GET /api/incoming-webhooks/:id/deliveries': ADMINS,
  'POST /api/webhooks/incoming/:id': credential("per-webhook HMAC signature"),
  // workspace.ts
  'GET /api/workspaces': READERS,
  'GET /api/workspaces/:id': READERS,
  'POST /api/workspaces': CONTRIBUTORS,
  'PUT /api/workspaces/:id': CONTRIBUTORS,
  'DELETE /api/workspaces/:id': CONTRIBUTORS,
};

/** The {@link ACCESS_MATRIX} key of a route; HEAD shares its GET route's access. */
export function accessKey(method: string, routePattern: string): string {
  return `${method === 'HEAD' ? 'GET' : method} ${routePattern}`;
}

/** The access a route requires, or undefined for a route the matrix does not list. */
export function routeAccess(method: string, routePattern: string): RouteAccess | undefined {
  const key = accessKey(method, routePattern);
  return Object.hasOwn(ACCESS_MATRIX, key) ? ACCESS_MATRIX[key] : undefined;
}
