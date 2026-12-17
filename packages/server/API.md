# REST API Reference

Complete reference for every HTTP endpoint exposed by `@promptsheon/server`.

All endpoints live under `/api/`. Endpoints with `:id` style parameters expect a path segment as documented per route. Body-validated endpoints use Zod schemas from `@promptsheon/shared`; when validation fails the server returns `422 Unprocessable Entity` with `{ error: { code: 'VALIDATION_ERROR', issues: [...] } }`. Not-found responses use `404 Not Found` with `{ error: { code: 'NOT_FOUND', message: '...' } }`.

---

## Health (`routes/health.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/health` | Liveness probe; verifies SQLite connectivity | — | `200 { status, db, timestamp }` / `503 { status, db, error, timestamp }` |

## Metrics (`routes/metrics.ts`)

Exists only when `PROMPTSHEON_METRICS_TOKEN` is set. Requires `Authorization: Bearer <metrics token>`; organization API keys are refused. Every figure is a total across the install; no organization, workspace or user identifier is exported.

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/metrics` | Prometheus scrape: evidence events accepted/dropped/failed and queue depth, execution jobs by state, oldest due job age, active alerts by severity, alert evaluation failures, process memory and uptime | — | `200` `text/plain; version=0.0.4` / `401 { error }` |

---

## Workspaces (`routes/workspace.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/workspaces` | List workspaces (paginated) | — | `200 Workspace[]` |
| `GET` | `/api/workspaces/:id` | Fetch one workspace | — | `200 Workspace` / `404` |
| `POST` | `/api/workspaces` | Create a workspace | `CreateWorkspaceSchema` | `201 Workspace` |
| `PUT` | `/api/workspaces/:id` | Update a workspace | `UpdateWorkspaceSchema` | `200 Workspace` |
| `DELETE` | `/api/workspaces/:id` | Delete a workspace | — | `204` |

---

## Projects (`routes/project.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/projects` | List projects (paginated, optionally filtered by `workspaceId`) | — | `200 Project[]` |
| `GET` | `/api/projects/:id` | Fetch one project | — | `200 Project` / `404` |
| `POST` | `/api/projects` | Create a project under a workspace | `CreateProjectSchema` | `201 Project` |
| `PUT` | `/api/projects/:id` | Update a project | `UpdateProjectSchema` | `200 Project` |
| `DELETE` | `/api/projects/:id` | Delete a project | — | `204` |

---

## Capabilities (`routes/capability.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/capabilities` | List capabilities (paginated, optionally filtered by `projectId`) | — | `200 Capability[]` |
| `GET` | `/api/capabilities/:id` | Fetch one capability | — | `200 Capability` / `404` |
| `POST` | `/api/capabilities` | Create a capability under a project | `CreateCapabilitySchema` | `201 Capability` |
| `PUT` | `/api/capabilities/:id` | Update a capability | `UpdateCapabilitySchema` | `200 Capability` |
| `DELETE` | `/api/capabilities/:id` | Delete a capability | — | `204` |

---

## Capability Versions (`routes/version.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/capability-versions` | List versions (paginated, optionally filtered by `capabilityId`) | — | `200 CapabilityVersion[]` |
| `GET` | `/api/capability-versions/:id` | Fetch one version | — | `200 CapabilityVersion` / `404` |
| `POST` | `/api/capability-versions` | Create a new immutable version (`manifest` is a string, `manifestHash` is the CAS hash) | `CreateVersionSchema` (`capabilityId`, `version`, `manifest`, `manifestHash`, `createdBy?`) | `201 CapabilityVersion` |
| `DELETE` | `/api/capability-versions/:id` | Delete a version | — | `204` |

---

## Manifests (`routes/manifest.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/manifests/:versionId` | Fetch the parsed manifest object for a version | — | `200 Manifest` (parsed JSON) / `404` |
| `POST` | `/api/manifests/:hash/evolve` | Evolve the manifest toward its goal as a durable job (`routes/goal-evolve.ts`); admin or editor. Answers with the result when it ends, or `202 { jobId, state }` under `Prefer: respond-async` | `{ maxIterations?, cooldownMs?, costBudget? }` | `200 EvolutionResult` / `202` / `404` / `409 EVOLUTION_IN_PROGRESS` / `429 USER_QUOTA_EXCEEDED` (the caller is at their daily quota; nothing is queued) \| `QUEUE_CAPACITY_EXCEEDED` \| `EVOLUTION_CAPACITY` / `503 EVOLUTION_FAILED` |

---

## Releases (`routes/release.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/releases` | List releases (paginated, optionally filtered by `capabilityId`) | — | `200 Release[]` |
| `GET` | `/api/releases/:id` | Fetch one release | — | `200 Release` / `404` |
| `POST` | `/api/releases` | Create a release (adds `capabilityVersionId`, `manifest`, `createdBy?` to `CreateReleaseSchema`) | `CreateBodySchema` (`CreateReleaseSchema` + `capabilityVersionId`, `manifest`, `createdBy?`) | `201 Release` / `404` when the capability is not the organization's, or a non-null `capabilityVersionId` is not its version `capabilityVersion` |
| `POST` | `/api/releases/:id/transition` | Apply a validated release state transition | `{ to, reason? }` | `200 Release` / `409` / `422` |
| `POST` | `/api/releases/:id/rollback` | Atomically roll back to a previous release | `{ toReleaseId? }` | `200 { rolledBack, reactivated }` |
| `PUT` | `/api/releases/:id/canary-rule` | Replace the canary rule of a canary or active release (admin or approver; audited as `release.canary_rule`). `windowSeconds` (1 to 2592000): the rollback monitor and rotation judge the release only on its evaluation runs that finished within it, and do nothing (reporting `no evaluation finished within the canary window`) when none did; absent or null judges on the newest run however old. `segmentExpr`: a declarative expression over `organization`, `user`, `environment` and `header.x-segment-*` (`==`, `!=`, `in [...]`, `and`, `or`, `not`, parentheses); while the release is a canary only matching runs may be routed to it, at `percent` of them. A window or segment left out or null is cleared | `CanaryRuleSchema` (`percent`, `windowSeconds?`, `segmentExpr?`, `liveSampleRate?` 0 to 1, null: the default 0.05, 0: off) | `200 Release` (with `canaryWindowSeconds`, `canarySegmentExpr`, `canaryLiveSampleRate`) / `404` / `409 INVALID_CANARY_STATE` / `422 VALIDATION_ERROR` (a segment that does not parse names what is wrong and at which character) |
| `GET` | `/api/releases/:id/canary-live` | The canary's sampled live runs compared with its stable release's runs for the same segment, within the canary window, as the rollback monitor reads them (any member) | - | `200 { canaryReleaseId, sampleRate, windowSeconds, canary, stable, baselinePassRate, sequential, decision, evidence }` (`decision`: `regressed`, `healthy`, `continue` or `insufficient-baseline`) / `404` / `503 UNAVAILABLE` |
| `PUT` | `/api/releases/:id/canary` | Set only the traffic share, keeping the stored window and segment | `{ percent }` | `200 Release` / `404` / `409 INVALID_CANARY_STATE` |

---

## Executions (`routes/execution.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/executions` | List executions (paginated, optionally filtered by `capabilityVersionId`). A run belongs to the capability version its release released (a replay to the original's); only a preview, which runs no release, is attributed by its manifest's hash, which identical manifests of other capabilities share | — | `200 Execution[]` |
| `GET` | `/api/executions/:id` | Fetch one execution | — | `200 Execution` / `404` |
| `POST` | `/api/executions` | Execute the manifest selected by an active release, or by a canary of it whose canary rule admits the request (its segment matches the caller, organization, `environment` and any `X-Segment-*` headers, and its percent draw falls on it), in which case the canary's own manifest runs and the execution is recorded against the canary; persists the execution. A run of a manifest built from an intent has each step checked against the confirmed intent; a step that drifted pauses the run for a person | `ExecuteManifestSchema` (`manifestHash`, `inputs`, `environment?`, `traceId?`) | `200 Execution` / `202 { status: 'paused', executionJobId, reason }` / `429 USER_QUOTA_EXCEEDED` (the caller is at their daily quota, or has none of their daily tokens or cost left beside their runs still in flight; the run's tokens and cost count against the caller, and while it is queued or running it holds all the tokens and cost the caller has left, so its spend is capped there) \| `QUEUE_CAPACITY_EXCEEDED` |
| `GET` | `/api/inbox` | The organization's runs a watchdog paused (a step drifted from the intent it was built for), most recently paused first, with the reason | — | `200 { items: PausedRunItem[] }` |
| `POST` | `/api/inbox/runs/:id/resume` | Queue a paused run to continue from its last completed step; audited. Admin, editor or approver | — | `200 ExecutionJob` / `404` / `409` when no longer paused |
| `POST` | `/api/inbox/runs/:id/cancel` | Cancel a paused run; audited. Admin, editor or approver | — | `200 ExecutionJob` / `404` / `409` when no longer paused |
| `GET` | `/api/executions/latest-run?manifestHash=…` | The caller's newest run of a manifest, running or ended, replays aside, so a reopened editor picks it up | — | `200 { run: ManifestRun \| null }` |
| `GET` | `/api/executions/:id/run` | One manifest run: its state, the nodes it reached and, once ended, its trace | — | `200 ManifestRun` / `404` |
| `POST` | `/api/executions/:id/cancel` | Cancel a manifest run or replay that has not ended, for the member who started it or an admin | — | `200 ManifestRun` / `403 RUN_CANCEL_FORBIDDEN` / `404` |
| `POST` | `/api/executions/:id/replay` | Replay an execution as a durable run. Waits and answers with the diff by default (leaving cancels it); `202` with the replay under `Prefer: respond-async` | — | `201 { execution, diff, executionJobId }` / `202` / `404` / `409 REPLAY_BUSY` \| `REPLAY_CANCELLED` / `410` / `429 USER_QUOTA_EXCEEDED` \| `QUEUE_CAPACITY_EXCEEDED` / `500 REPLAY_FAILED` |
| `GET` | `/api/executions/:id/replays/latest` | The newest replay of an execution with its progress and, once recorded, its diff | — | `200 { replay \| null }` |

---

## Datasets (`routes/dataset.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/datasets` | List datasets (paginated, optionally filtered by `capabilityId`) | — | `200 Dataset[]` |
| `GET` | `/api/datasets/:id` | Fetch one dataset | — | `200 Dataset` / `404` |
| `POST` | `/api/datasets` | Create a dataset | `CreateDatasetSchema` | `201 Dataset` |
| `DELETE` | `/api/datasets/:id` | Delete a dataset | — | `204` |
| `GET` | `/api/datasets/:id/cases` | List the cases belonging to a dataset | — | `200 DatasetCase[]` |
| `POST` | `/api/datasets/:id/cases` | Append a case to a dataset | `CreateCaseSchema` (`inputs`, `expected`, `description?`) | `201 DatasetCase` |
| `DELETE` | `/api/datasets/:datasetId/cases/:caseId` | Delete a single case | — | `204` |

---

## Eval Runs (`routes/eval.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/eval-runs` | List eval runs (paginated, optionally filtered by `releaseId`), each naming what it evaluated: `capabilityId`, `capabilityName`, `releaseVersion`, `releaseEnvironment`, `datasetName` and `datasetSealed` | — | `200 EvalRunListItem[]` |
| `GET` | `/api/eval-runs/:id` | Fetch one eval run | — | `200 EvalRun` / `404` |
| `POST` | `/api/eval-runs` | Create an eval run record | `CreateEvalRunSchema` (`releaseId`, `datasetId`, `scorer`) | `201 EvalRun` / `404` / `422 DATASET_SEALED` (a sealed dataset is never sent to an agent endpoint; evaluate a release on it instead) |
| `GET` | `/api/eval-runs/:id/results` | List the per-case results of an eval run, each with the `case` it scored (`inputs`, `expected`, `description`; null once the case is removed) | — | `200 EvalResultWithCase[]` / `403 DATASET_SEALED` for a non-admin when the run's dataset is sealed (the cases' inputs and expected answers are withheld with the results) |
| `POST` | `/api/eval/run` | Execute an eval run via the Strands `EvaluationAgent`; `getActualUrl` is the endpoint the agent calls to obtain the actual output for each case | `RunEvalSchema` (`evalRunId`, `getActualUrl`) | `200 EvalRun` (updated) / `404` / `422 DATASET_SEALED` |

---

## Preconditions (`routes/precondition.ts`)

A precondition is a program that must exit 0 before any version of its capability runs. Every enabled precondition of the capability runs on the server, in the order it was added, before `POST /api/executions` (a preview of a draft included), before `POST /api/executions/:id/replay`, again before every attempt of a queued run on a worker, and before every other piece of work that invokes the capability: an executed suite run (`POST /api/eval-suites/:id/execute` and its `…/runs/:runId/resume`), a release evaluation (`POST /api/releases/:id/evaluate`, and `eval` schedules), a red-team campaign (`POST /api/red-team/campaigns`, `red-team` schedules and each release candidate's campaign) and a self-evolve cycle (both `…/self-evolve/run` routes, schedules, regressions and the observer). Work that names a version checks that version's capability; work that names only the capability checks the capability. The first that does not pass refuses the invocation, before anything is recorded, traced or sent to a model:

```json
{ "error": { "code": "PRECONDITION_FAILED", "message": "precondition \"db reachable\" did not pass: exited with code 2", "precondition": { "id": "…", "name": "db reachable", "outcome": "failed", "checkedAt": "…" } } }
```

with status `409`. An attempt already queued that fails one ends `failed` with an error starting `PRECONDITION_FAILED:`. A streamed run (`Accept: text/event-stream`) has already answered `200`, so it is told in an `error` event whose data is `{ "event": "run_refused", "code": "PRECONDITION_FAILED", "message": …, "precondition": … }`, followed by the `done` event; a run refused for a quota or a full queue is told the same way with its own `code`. A schedule refused by one settles its decision `failed` with the message; a release candidate's refused campaign is audited as `release.red_team_not_started`.

**How it runs.** Without a shell: `argv[0]` is started with the rest of `argv` as its arguments, nothing expanded. It must be an absolute path the operator listed in `PROMPTSHEON_PRECONDITION_EXECUTABLES` (comma-separated, exact match); with none listed, the default, every enabled precondition is `refused` and its capability cannot be invoked. The process gets only `PATH=/usr/bin:/bin`, `HOME` and `TMPDIR` set to a fresh empty working directory (removed afterwards), and `LANG`/`LC_ALL=C`: none of the server's variables. With `PROMPTSHEON_PRECONDITION_USER` set (an account name or numeric uid), it runs as that account's uid and gid, in a working directory the account owns; the server refuses to start unless it can run processes as the account and the account is neither root nor its own (see `docs/operations/execution.md`). It has no stdin, runs in its own process group, and the group is killed after `timeoutSec` or once it writes more than 64 KiB. A check's result is reused for 15 seconds per precondition, and a new check runs at once after an edit; each check that runs is stored as `lastCheck` and audited as `precondition.check`.

**Writing one.** Admins only; each write is audited (`precondition.create`, `precondition.update` with before and after, `precondition.delete`) in the same transaction. Give `argv` (1–64 strings) or `command`, a line split once by a strict tokenizer: whitespace separates arguments, single quotes keep text literally, double quotes and backslashes work as in a POSIX shell, and unquoted shell syntax (`| & ; < > ( ) $ \` * ? [ ] { } ~ # !`), `$` or backquote inside double quotes and control characters are refused with `422 INVALID_COMMAND`. An enabled precondition whose program is not allowed is refused with `422 EXECUTABLE_NOT_ALLOWED`; a disabled one may name any program, and is checked again when enabled.

`Precondition`: `{ id, capabilityId, name, argv, command, timeoutSec, enabled, createdAt, updatedAt, lastCheck }`; `command` is `argv` shell-quoted for display; `lastCheck` is `{ outcome: passed|failed|timed_out|output_exceeded|error|refused, checkedAt, detail, exitCode, durationMs }` or null. A precondition written before migration 134 whose command needed a shell has `argv: []`, is disabled, and keeps its text in `command` until an admin gives it an argv.

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/preconditions` | List a capability's preconditions, in the order they run (`capabilityId` query; none without it) | — | `200 Precondition[]` |
| `GET` | `/api/preconditions/:id` | Fetch one precondition | — | `200 Precondition` / `404` |
| `POST` | `/api/preconditions` | Create a precondition (admin) | `CreatePreconditionSchema` (`capabilityId`, `name`, `argv` or `command`, `timeoutSec?` 1–3600, default 60, `enabled?`) | `201 Precondition` / `404` / `422 INVALID_COMMAND` / `422 EXECUTABLE_NOT_ALLOWED` |
| `PUT` | `/api/preconditions/:id` | Change a precondition (admin) | `UpdatePreconditionSchema` (`name?`, `argv?` or `command?`, `timeoutSec?`, `enabled?`) | `200 Precondition` / `404` / `422` |
| `DELETE` | `/api/preconditions/:id` | Delete a precondition (admin) | — | `204` |

---

## Alert Rules (`routes/alert.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/alert-rules` | List all alert rules | — | `200 AlertRule[]` |
| `GET` | `/api/alert-rules/:id` | Fetch one alert rule | — | `200 AlertRule` / `404` |
| `POST` | `/api/alert-rules` | Create an alert rule | `CreateAlertRuleSchema` | `201 AlertRule` |
| `PUT` | `/api/alert-rules/:id` | Update an alert rule | `UpdateAlertRuleSchema` | `200 AlertRule` |
| `DELETE` | `/api/alert-rules/:id` | Delete an alert rule | — | `204` |
| `GET` | `/api/alerts` | List active alerts (optionally filtered by `status`) | — | `200 Alert[]` |
| `PUT` | `/api/alerts/:id/acknowledge` | Acknowledge an alert (sets `acknowledgedAt`) | — | `200 Alert` |

---

## Schedules (`routes/schedule.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/schedules` | List schedules (paginated) | — | `200 Schedule[]` |
| `GET` | `/api/schedules/:id` | Fetch one schedule | — | `200 Schedule` / `404` |
| `POST` | `/api/schedules` | Create a schedule | `CreateScheduleSchema` (`workspaceId`, `releaseId`, `kind`, `cron`, `enabled?`) | `201 Schedule` |
| `PUT` | `/api/schedules/:id` | Update a schedule (`cron`, `enabled`, `nextFireAt`) | `UpdateScheduleSchema` | `200 Schedule` |
| `DELETE` | `/api/schedules/:id` | Delete a schedule | — | `204` |

---

## Settings (`routes/settings.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/settings` | List all settings (CRDT-backed); provider-key settings are left out | — | `200 Setting[]` |
| `GET` | `/api/settings/:key` | Fetch one setting; a provider-key setting reads as missing | — | `200 { key, value }` / `404` |
| `PUT` | `/api/settings/:key` | Set a setting value | `SetSettingSchema` (`value: unknown`) | `200 { key, value }` |
| `GET` | `/api/provider/status` | Platform operators: the provider and model, whether a key is stored (never the key or its vault reference), and the caller's organization's newest model call | — | `200 { provider, model, keyStored, customBaseUrl, lastCall }` |
| `POST` | `/api/provider/test` | Platform operators: one minimal model call (`ping`, 16 output tokens) through the router and spend gate, booked under `provider-connection-test`; a provider or cost-cap refusal is a failed result | — | `200 { outcome, provider, model, at, latencyMs, costUsd, reachedProvider, message, errorKind }` / `409 PROVIDER_NOT_CONFIGURED` |

---

## Server-Sent Events (`routes/sse.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/events/:channel` | Subscribe to an SSE channel (`text/event-stream`); events: `log`, `progress`, `status`, `error`, `complete`, `heartbeat`, `alert` | — | `200 text/event-stream` (long-lived) |

---

## Approvals (`routes/approval.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/approvals/pending` | List releases in review with canonical manifest approvals | — | `200 { approvals: [...] }` |
| `GET` | `/api/approvals?releaseId=...` | Fetch manifest approval decisions for a release | — | `200 Approval summary` |
| `POST` | `/api/releases/:releaseId/approvals` | Record the authenticated user's release decision | `{ decision, comment? }` | `201 Approval summary` |

---

## Self-Evolve (`routes/self-evolve.ts`)

A cycle measures the capability's active release (target environment, default `prod`) against its dataset and `selfEvolveMinScore`, lets the goal evolver revise the weakest node, and files a revision that beats the release on held-out cases as a mutation proposal. Nothing activates automatically: the proposal needs an independent eval-suite run, approval and the release gate. Cycles run in the background; each persists in `self_evolve_cycles`.

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `POST` | `/api/capabilities/:id/self-evolve/run` | Start a cycle | — | `202 { cycle, state }` or a refusal below |
| `POST` | `/api/self-evolve/run` | Same, capability in the body | `{ capabilityId }` | as above |
| `GET` | `/api/capabilities/:id/self-evolve` | Current state (alias: `GET /api/self-evolve/:capabilityId/state`) | — | `200 SelfEvolveState` / `404` |
| `GET` | `/api/capabilities/:id/self-evolve/cycles?limit=N` | Cycle history, newest first (`limit` 1-100, default 20) | — | `200 { cycles }` / `404` |
| `POST` | `/api/capabilities/:id/self-evolve/cycles/:cycleId/cancel` | Cancel a running cycle, for the member who started it or an admin (a cycle the platform started: an admin). The cancel is written to the cycle; whichever server runs it stops within about a second, aborting its model calls, and ends it `cancelled` with what it spent, recorded as a decision. A cycle already ended is returned as it is | — | `200 { cycle }` / `403 SELF_EVOLVE_CANCEL_FORBIDDEN` / `404` |

`SelfEvolveState`: `enabled`, `status` (`idle` | `running` | `healthy` | `proposed` | `no_improvement` | `failed` | `cancelled`), `cycleCount`, `lastEvalScore?`, `lastRevisionHash?`, `lastProposalId?`, `lastError?`, `nextEligibleAt?` (epoch ms), `lastCycle?`. A cycle interrupted by a restart is marked `failed` at boot.

Refusals (no spend has happened):

| Status | Code | Cause |
|--------|------|-------|
| 404 | `NOT_FOUND` | Unknown capability in this organization |
| 409 | `SELF_EVOLVE_DISABLED` | `PROMPTSHEON_SELF_EVOLVE_ENABLED` or the capability's `selfEvolveEnabled` is off |
| 409 | `SELF_EVOLVE_IN_PROGRESS` | A cycle is already running for the capability |
| 429 | `SELF_EVOLVE_COOLDOWN` | Cooldown not elapsed; `Retry-After` carries the seconds |
| 409 | `SELF_EVOLVE_REVISION_LIMIT` | `selfEvolveMaxRevisions` proposals already exist for the active release |
| 409 | `SELF_EVOLVE_NO_ACTIVE_RELEASE` | No active release in the target environment |
| 409 | `SELF_EVOLVE_DATASET_MISSING` | The evaluation dataset no longer exists |
| 422 | `SELF_EVOLVE_INVALID_MANIFEST` | The active manifest does not parse |

Each cycle is capped by `PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD` (default 1). Other triggers: a `self-evolve` schedule, and the monitor that starts a cycle when the last 24 hour mean of live `judge_score` (at least 5 samples, needs `PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE` above 0) drops below the minimum. See [self-evolve operations](../../docs/operations/self-evolve.md).

---

## Idea Planner (`routes/idea.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `POST` | `/api/ideas/plan` | Decompose a free-form idea into a manifest DAG with goal and synthetic eval cases | `PlanIdeaSchema` | `200 PlannedDAG` / `503 PLANNER_UNAVAILABLE` |

When the model returns unusable output the response is still `200`, with a single-node plan, `degraded: true` and a `degradedReason`. Clients must check `degraded` before presenting the plan as a real decomposition. An unreachable model yields `503`.

---

## OpenAI-compatible gateway (`routes/openai-gateway.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `POST` | `/v1/chat/completions` | Chat completion through the gateway (buffered SSE when `stream: true`) | messages, `model`, `provider?`, `temperature?`, `stream?` | `200 chat.completion` / `422` / `429 RATE_LIMITED` / `502 PROVIDER_ERROR` |

`finish_reason` mirrors the provider stop reason: `length` when output hit `max_tokens`, `content_filter` for a refusal or content filter, `stop` otherwise. A truncated answer is therefore never reported as `stop`. A provider failure returns its upstream status (`429`, or `502` when none) with `{ error: { code, message } }`.

---

## Experiments (`routes/experiment.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/releases/:id/experiments` | Variants, assignments and raw comparison | — | `200` |
| `GET` | `/api/releases/:id/experiments/summary?alpha&bayesSamples&minCases` | Significance report | — | `200 { summary }` (`summary: null` when there are no observations) |
| `POST` | `/api/releases/:id/experiments` | Add a variant | variant | `201` |
| `POST` | `/api/experiments/:variantId/assignments` | Record a case outcome (`pass`, `fail`, `borderline`, `error`) | assignment | `201` |

The summary reports, per pair, a two-sided Fisher exact `pValue`, `meanDiff` with a Newcombe 95% interval `diffCi95`, Wilson 95% `intervalA` / `intervalB`, a `verdict` (`significant` | `not_significant` | `inconclusive`) and `significant`. Alpha is Bonferroni-adjusted across pairs (`alphaAdjusted`). `bayesian` entries give `probABeatsB` and 95% credible intervals. The report `verdict` is `winner`, `no_difference` or `inconclusive`; `winner` is set only when one variant has the strictly highest pass-rate and is significant against every other. An arm with fewer than `minCases` (default 5) conclusive cases, or none, makes the verdict `inconclusive` and names no winner.

---

## Reasoning Compiler (`routes/compiler.ts`)

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `POST` | `/api/compiler/compile` | Compile a `Manifest` into a `CapabilityPlan` (DAG of capability invocations) via the `ReasoningCompiler`; optional `capabilityContext` and `constraints` steer best-fit selection | `CompileSchema` (`manifest: ManifestSchema`, `capabilityContext?`, `constraints?`) | `200 CapabilityPlan` |
| `POST` | `/api/compiler/decompile` | Reverse a `CapabilityPlan` back into the originating `Manifest` | `DecompileSchema` (`manifest: ManifestSchema`) | `200 { original: CapabilityPlan }` |

Compile and decompile run as durable `model-task` jobs: the caller waits for the answer by default (leaving cancels it), or gets `202` with the task under `Prefer: respond-async`. A task without an organization answers `401 NO_ORG_CONTEXT`; a cancelled one `409 MODEL_TASK_CANCELLED`; a full queue `429 QUEUE_CAPACITY_EXCEEDED`. `POST /api/knowledge/curate` runs the same way.

| Method | Path | Purpose | Body | Response |
|--------|------|---------|------|----------|
| `GET` | `/api/model-tasks/latest?tasks=…` | The caller's newest of the named model tasks (`compile`, `decompile`, `curate`), running or ended | — | `200 { task: ModelTask \| null }` |
| `GET` | `/api/model-tasks/:jobId` | One model task: state, model calls and spend so far and, once ended, its result or failure | — | `200 ModelTask` / `404` |
| `POST` | `/api/model-tasks/:jobId/cancel` | Cancel a model task that has not ended, aborting its model call in flight; for the member who asked or an admin | — | `200 ModelTask` / `403 MODEL_TASK_CANCEL_FORBIDDEN` / `404` |

---

## Conventions

- **Pagination** — query parameters `page` (default 1) and `pageSize` (default 20, max 100) via `PaginationSchema`.
- **IDs** — UUIDs, validated as `z.string().uuid()` by the relevant schemas.
- **Error envelope** — every error response is `{ error: { code: ErrorCode, message, issues? } }` (`routes/validate.ts`). Validation failures are `422 VALIDATION_ERROR`; unknown resources are `404 NOT_FOUND`; a missing organization is `401 NO_ORG_CONTEXT`. A model call stopped by a spend cap fails the node with a reason starting `cost-cap:` rather than an HTTP error; see [cost control](../../docs/operations/cost-control.md).
- **Release gate** — a release is judged by its newest completed evaluation run (status `passed`, score at least 0.7); see [release gate](../../docs/operations/release-gate.md).
- **Auth** — when `PROMPTSHEON_AUTH=true`, requests must carry an API key (`Authorization: Bearer <key>` or `X-API-Key`). API keys are bound to one organization at issuance; a conflicting `X-Org-Id` is rejected.
- **Content-Type** — `application/json` for request and response bodies; `text/event-stream` for SSE.
