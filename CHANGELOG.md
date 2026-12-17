# Changelog

All notable changes to Promptsheon are documented in this file.
The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- A rubric with two or more score anchors passes a run only when it scores
  above the second-highest anchor. A run the judge placed at "partial: misses
  a requirement" used to pass, because the judge's pass threshold is 0.5; it
  now fails. On the seeded defects the judge now catches 30 of 30 (all 7
  omissions, up from 5), at the cost of one false alarm in 10 clean runs: a
  clean answer the judge itself rated partial now fails instead of passing.
- A drift objection to a step a run has just completed no longer stops the
  whole run. Steps that depend on the objected step are held; independent
  steps finish and are kept, and the run then pauses with the objection as
  its reason and raises the drift alert. A resume replays the finished steps
  instead of running them again, so each step is paid for once; before,
  independent steps in flight were cancelled and paid for again on resume.
  If the run ends another way first (cancelled, out of time, failed), the
  alert is still raised for each held objection. A tool call waiting for an
  access decision still pauses the run at once.
- A replayed node completed before the run had a reviewer is reviewed on its
  output alone: the review is told its tool calls were not kept, and the run
  records `context.lost` (`review-tool-calls`). A reviewed node that made no
  tool calls keeps an empty list, so a resumed review can tell "made no
  calls" from "calls not kept".
- A gateway call that names its own `baseUrl` without its own `apiKey` is
  refused with "a caller-supplied baseUrl needs a caller-supplied apiKey"
  instead of "Anthropic API key missing", and the playground answers 422
  `VALIDATION_ERROR` for such a request before queuing a task.
- The custom provider's base URL setting is now `llm.customBaseUrl`. A value
  stored under `llm.baseUrl` is moved on the next settings read, and `PUT
  /api/settings/llm.baseUrl` answers 422 `SETTING_RENAMED`.
  `AppConfig.llm.baseUrl` is replaced by `llm.baseUrls { anthropic?, openai?,
  custom? }`, and `LlmRouter`'s second constructor argument takes that object.
  A custom provider that relied on `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL`
  as its base must now set `LLM_BASE_URL` or `llm.customBaseUrl`.
- OpenAI agent models use Chat Completions on every endpoint, the protocol
  the gateway uses, instead of the Responses API on non-Azure bases.
- The `vault.key_rotate` audit entry records `scope: "platform"`, the
  operator's organization and how many organizations' secrets moved, and the
  rotate response adds `organizations`. The console's Vault page tells
  non-operators that the platform operator manages the keyring.
- `FAULT_ONLY` subset fault runs write their result to
  `<tmpdir>/promptsheon-unpublished/fault.json`, replacing the previous subset
  result, and remove the temp directories earlier subset runs left.
- Agent models on the openai provider add `/v1` to a base URL that lacks it,
  as the gateway does.
- `migration-rollback.md` describes how migrations are applied: in batches,
  one exclusive transaction each, with a table rebuild alone in its own.
- `NodeReviewer` and `ExecuteOptions.reviewNode` take an `AbortSignal` as a
  second argument, and `IntentDriftReviewer.review` an optional `signal`.
  Completed checkpoints carry `reviewed: true` once reviewed.
- `promptsheon evidence verify` names the key that verified a file. It
  refuses a JSON `.sig` that names no key (`unnamed-key`); bare signatures
  from the first signing CLI are still checked against every key. A signed
  export whose key-id header is missing is refused by the CLI and the console
  instead of being saved with an unnamed signature.
- `docs/operations/evidence.md` states what a paged evidence export holds when
  records arrive while it pages, and `migration-rollback.md` describes the
  migration lock and its wait.
- `docs/operations/evidence.md` documents the `503 DATABASE_BUSY` retry
  contract.
- The console's evidence Export JSON saves every page in turn, one click a
  page, each with its own `.sig`, continuing with the export's original
  filters; a failed page can be retried without losing those already saved.
  It used to save only the newest 500 records.
- The console's evidence and audit report downloads save the exact bytes the
  server sent, with a `<file>.sig` sidecar, so `promptsheon evidence verify`
  checks them. Each export page names its filters inside the signed body, and a
  trace export refuses (422) a cursor or filter it would ignore.
- Retention now also deletes suite runs' kept supplied trials and trial results,
  and marks a run whose results it deleted (`resultsPurgedAt`, migration 120).
  Resuming such a run answers 409 `EVAL_RUN_RESULTS_PURGED` instead of executing
  and charging its cases again. A continued release evaluation covers its
  datasets' current cases, so cases added since it started are scored too.
- A playground run's sealed endpoint key is erased from its stored job as soon
  as the run completes, fails, is cancelled or times out; a run still queued or
  running keeps it, so it can be picked up after a restart.
- Durable jobs hold a 30 s lease, renewed every 10 s
  (`PROMPTSHEON_EXECUTION_LEASE_MS`, 1000 to 600000; `PROMPTSHEON_EXECUTION_HEARTBEAT_MS`,
  at most half the lease, a third of it when unset). A job left by a killed
  worker is taken over within about one lease instead of up to 300 s; the
  per-run time limit stays 50 minutes.
- The SQLite busy timeout defaults to 250 ms instead of 5 s
  (`PROMPTSHEON_DB_BUSY_TIMEOUT_MS`, 0 to 60000). Behaviour change for API
  callers: a write that finds the database locked by another process answers
  503 `DATABASE_BUSY` with `Retry-After: 1` (before, it blocked every request
  on that server for up to 5 s, then answered 500).
- The `goal-evolution.cancelled` decision's evidence includes `startedBy` and
  `cancelledBy`. Migration 119 adds per-attempt spend and `execution_jobs.cancelled_by`.
- `POST /api/eval-suites/:id/runs/:runId/resume` now resumes supplied-trial
  runs instead of answering 422; an unknown run answers 404 before any other
  check. `POST /api/releases/:id/evaluate` and `eval` schedules continue the
  release's latest evaluation a server stop cut short: the 202 `runs` lists the
  continued runs, each with `resumedFrom`, and the reported `costUsd` and the
  schedule decision's cost cover only the continuation.
- A playground caller that disconnects while waiting now cancels its run. A
  run cancelled while the caller waits answers 409 `MODEL_TASK_CANCELLED`; a full
  queue 429 `QUEUE_CAPACITY_EXCEEDED`. A caller-supplied endpoint `apiKey` is kept
  with its job, sealed by the vault's active key, and the playground page says so.
- The evidence export and the audit report are serialized by the server and
  sent as `application/json; charset=utf-8`, so the signed bytes are the bytes
  sent; their JSON is unchanged. The server does not start when
  `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE` is set but unreadable or not Ed25519.
- Compiles, decompiles and knowledge curations run as durable `model-task`
  jobs (migration 115), and replays as durable manifest runs, so they survive
  a closed tab, a proxy timeout and a server restart. `POST /api/compiler/compile`,
  `/api/compiler/decompile`, `/api/knowledge/curate` and
  `/api/executions/:id/replay` still wait and answer as before by default;
  under `Prefer: respond-async` they answer 202 with the job to follow.
  Behaviour changes, with migration guidance:
  - A caller that disconnects while waiting now cancels the task or replay
    (before, it ran on). Callers that want it to finish regardless should send
    `Prefer: respond-async` and poll the job.
  - A second replay of the same execution while one is unfinished answers 409
    `REPLAY_BUSY`; wait for the first (`GET /api/executions/:id/replays/latest`)
    or cancel it (`POST /api/executions/:runId/cancel`).
  - A replay that was cancelled answers 409 `REPLAY_CANCELLED`; one that failed
    answers 500 `REPLAY_FAILED` with the run's error. The 201 body gains
    `executionJobId`.
  - A compile or decompile without an organization answers 401
    `NO_ORG_CONTEXT` (before, 402 from the spend gate).
  - A cancelled compile or curation answers 409 `MODEL_TASK_CANCELLED`; a full
    run queue answers 429 `QUEUE_CAPACITY_EXCEEDED`.
  - The trace page's auto-eval client no longer offers the LLM judge: it runs
    only the deterministic evaluators (milliseconds). API callers keep
    `judgeModel`.
- The member who started a red-team campaign may now cancel it, as may an
  admin, from any server: the cancel is kept on the campaign and the server
  running it stops within about a second, aborting the attacker call in
  flight. The route answers 202 `{ cancelling, campaign }`, 403
  `CAMPAIGN_CANCEL_FORBIDDEN`, 404, or 409 `NOT_RUNNING`.
- An evaluation run cancelled on another server now stops within about a
  second rather than at the next 15 s heartbeat, and its judge call in flight
  is aborted instead of finishing first.
- `/v1/chat/completions` now follows the OpenAI Chat Completions format
  faithfully: system and developer messages go to the provider's system slot
  and multi-turn conversations are sent as turns (no longer flattened into
  one `role: text` prompt); `max_tokens` / `max_completion_tokens` set the
  output budget; requests that name no `provider` go to the server's
  configured provider instead of OpenAI; and parameters the gateway cannot
  honour are refused with a 422 naming them. Streams carry a separate
  `finish_reason` chunk, the usage chunk when `stream_options.include_usage`
  is set, and end with `data: [DONE]` only on success; a mid-stream failure
  is an `error` event. A client disconnect cancels the provider call. Error
  bodies add OpenAI's `type` and `param`; an upstream 401 answers 502
  `PROVIDER_AUTH_FAILED` and a missing provider key 400
  `PROVIDER_NOT_CONFIGURED`; a refusal is an empty `content_filter`
  completion.
- The SDK's Vercel AI SDK, LlamaIndex and Haystack adapters share one gateway
  client: real SSE streaming everywhere (Haystack no longer splits a buffered
  answer into words; LlamaIndex `complete`/`chat` accept `stream: true`), a
  Vercel `finish` part with usage and mapped finish reasons, and typed
  `PromptsheonGatewayError`s. Tool messages are refused instead of dropped.
- Saving `llm.provider`, `llm.model` or `llm.baseUrl` through the settings API
  applies to the next model call without a restart.
- An intent outcome a shutdown interrupts now continues from the attempts it
  saved instead of starting over: attempts that ended are not run again, the
  attempt under way is redone (rejoining its durable run when one is still
  under way), and everything every pass spent counts toward the one run
  budget. Its progress keeps the earlier attempts.
- The cap of 8 evaluation runs working at once per organization now holds
  across every server sharing the database: a run is admitted by counting the
  organization's running suite and eval runs with a fresh heartbeat (a release
  evaluation counts once), in the same transaction that records it, so two
  servers cannot both take the last place. A refused run still answers 429
  `EVAL_RUN_CAPACITY`.
- The datasets page pages through a capability's datasets (Previous / Next,
  page N of M), and the evaluation page's dataset select can load more than
  the first 100.

### Added
- An agent's settings (such as a go-live cutoff) are asked for when it is built, fixed for that version, shown on the intent page and passed to every run; a run missing one is refused with 409 `SETTINGS_MISSING` before any model call.
- Canaries are judged on a sample of their live traffic (default 5%, set per canary) against their stable release, and one that regresses is rolled back (`GET /api/releases/:id/canary-live`).
- An eval suite runs the active release on its datasets (`PUT /api/eval-suites/:id/datasets`, `POST /api/eval-suites/:id/evaluate`); its runs are listed under `GET /api/eval-runs?suiteId=`.
- A capability can be bound to a repository file; a merge that changes the file makes its next version, and one the capability cannot accept is refused with 422 `CAPABILITY_SYNC_FAILED` (`/api/capabilities/:id/repo-binding`, `GET /api/merge-requests/:id/capability-sync`).
- Preconditions can run as a dedicated OS user (`PROMPTSHEON_PRECONDITION_USER`); the server refuses to start if it cannot switch to it.
- Suite runs, release evaluations, red-team campaigns and self-evolve cycles check the capability's preconditions first, and a streamed run that is refused sends a `run_refused` event.
- Settings shows whether the model provider is connected and can test it with one call (`GET /api/provider/status`, `POST /api/provider/test`); provider-key settings are left out of `GET /api/settings`.
- A dataset case can be edited in place (`PUT /api/datasets/:datasetId/cases/:caseId`): sealed datasets stay admin-only and each change is audited. The eval run page names its dataset and links to its cases.
- Every page of a capability is linked from a section bar above it (Overview,
  Runs, Datasets, Evaluations, Releases, Preconditions, Self-evolve) under a
  Registry › capability breadcrumb. Datasets and evaluations could only be
  reached by typing their URL.
- Alerts are in the sidebar (Overview › Alerts, Observability › Alert rules)
  with a count of active alerts nobody has acknowledged, shown on the group
  even while it is collapsed, and the control plane lists them above
  everything else. The count is read again each minute. Each alert links to
  where to look: a spend alert to Traces and Cost & analytics, a release
  alert to each release it names. The alerts page lists only active alerts
  and can acknowledge one.
- `GET /api/audit` names each entry's actor (`actorName`) and resource
  (`resourceLabel`, such as `City namer v2 · production` for a release) and
  gives a release's `capabilityId`, all looked up in the caller's
  organization and null where they cannot be resolved. The audit log shows
  actions in words with the names, and an entry links to the page of what it
  records and to its capability.
- The trace page shows the run's answer, node by node, and links to the run;
  the run page links to its trace and its capability, and its back link
  returns to the capability's runs instead of the releases list.
- Merge requests show their change. `GET /api/merge-requests/:id/diff`
  (any member) lists each file the reviewed source commit adds, modifies or
  deletes against the target branch's head, with unified line hunks, and the
  console's merge request page shows the file list and each file's diff.
  Once merged, a request is diffed against the head its target had before
  the merge (migration 134 records it; requests merged earlier answer
  `409 MERGE_BASE_UNAVAILABLE`). Binary files and files over 256 KiB are
  listed without hunks, and at most 300 files are listed.
- `GET /api/releases/:id/promotion-checks` (any member) answers each
  promotion gate as the server judges it (approvals counted under the
  maker-checker rule, passing evaluation, verified signature) and
  `blockedBy`, the refusal a promotion would give now.
- `GET /api/releases/:id/signing-payload?signedAt=` (any member) answers
  exactly what an operator signs: the U+001F-joined message, its SHA-256
  digest and the signing time to post back, built by the functions the sign
  route verifies with.
- Capability preconditions are enforced. Before a run, a replay, a preview of
  a capability's draft and every attempt of a queued run (a resumed or retried
  one included), each enabled precondition of the capability runs on the
  server, in the order it was added; the first that exits non-zero, runs past
  its timeout, writes more than 64 KiB, cannot start or is refused stops the
  invocation with `409 PRECONDITION_FAILED` naming it, before any trace or
  model call. A queued attempt that fails one ends with an error starting
  `PRECONDITION_FAILED:`. Each check is stored as the precondition's
  `lastCheck` and appended to the audit chain (`precondition.check`); its
  result is reused for 15 seconds, and at once replaced after an edit. The
  console's preconditions page shows the last check, and lets admins edit a
  precondition's command and timeout and delete it.
- `PROMPTSHEON_PRECONDITION_EXECUTABLES`: the comma-separated absolute paths of
  the only programs a precondition may run. Unset (the default), the server
  runs none, and every invocation of a capability with an enabled
  precondition is refused until the operator lists the program.
- Migration 133 adds `preconditions.argv` and the last-check columns. At
  startup the server splits each existing command line into an argv; one
  that relied on a shell (a pipe, `$VARIABLE`, `;`, ...) is disabled, keeps its
  text, gets a `refused` last check saying why, and is logged.
- The canary rule's evaluation window and segment are now stored and used;
  `PUT /api/releases/:id/canary-rule` used to check and audit them but keep
  only the percent (migration 132 adds `releases.canary_window_seconds` and
  `canary_segment_expr`; both export with the organization). With
  `windowSeconds` set (1 second to 30 days, up from at most a day, and no
  longer 0) the rollback monitor and scheduled rotation judge a canary only
  on its own evaluation runs that finished within the window, and when none
  did they do nothing and say so (`no evaluation finished within the canary
  window`). `segmentExpr` is a small declarative language (`organization`,
  `user`, `environment` and `header.x-segment-*` compared with `==`, `!=`
  and `in [...]`, joined by `and`, `or`, `not`), parsed when written and
  refused with `422` naming what is wrong and where; it is never executed.
  The rule replaces the stored one whole, so a window or segment left out is
  cleared.
- Canaries now take traffic. A run used to be served only by active releases
  of its manifest, so a canary's percent sent it nothing. A run of an active
  release's manifest may now be routed to a canary of the same capability
  and environment: a request inside the canary's segment goes to it with
  probability equal to its percent, any other request stays on the active
  release. The canary's own manifest runs and the execution is recorded
  against the canary and its version. `POST /api/executions` passes the
  caller, organization, environment and `X-Segment-*` headers to the
  segment; no other header can be matched.
- The release page's canary control sets the whole rule (percent, window,
  segment), checking the segment with the server's parser before it sends,
  and shows the stored window and segment.
- The datasets page lists a dataset's cases (inputs, expected answer,
  description) with a Remove action, paged. A sealed dataset's cases show as
  hidden to anyone but an admin.
- An admin can create a sealed dataset from the console ("Sealed (admins
  only)", with what sealing hides from whom). `POST /api/datasets` takes
  `sealed`; a non-admin asking for a sealed dataset gets 403
  `DATASET_SEALED`.
- Browser tier 27 runs against the real server: a vault secret write refused
  as `DATABASE_BUSY` while another connection holds the write lock (retried
  three times and reported with nothing kept, or stored once when the lock is
  released), a vault purge request on the audit chain shown on the audit page
  without secret values, and a release evaluation interrupted by a dead
  server that starts afresh and shows why.
- Tests showing that Claude on Azure AI Foundry
  (`…services.ai.azure.com/anthropic`, with or without `/v1` or
  `?api-version=`) is called at `/anthropic/v1/messages` exactly once on the
  agent path, the gateway and the connection test.
- A startup warning when authentication is on and
  `PROMPTSHEON_OPERATOR_ORG_ID` is unset: no one can then list or rotate the
  vault key over HTTP.
- `PROMPTSHEON_OPERATOR_ORG_ID` names the organization whose admins operate
  the platform. Unset, no one can list or rotate the vault key while
  authentication is on.
- A release evaluation that started afresh keeps its `freshStartReason` on
  its runs (migration 123); the eval run, eval list and capability eval pages
  show it.
- `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` (default 120000, 0 to 3600000) sets
  how long a starting server waits on another process's write lock while
  migrating.
- The audit report (`GET /api/audit/report`) is paged by cursor: at most 1000
  entries a page in chain order, each page signed, with `cursor` and
  `nextCursor` inside the signed body so a missing or reordered page shows.
  A caller sending no cursor gets the first page; a `limit` above 1000 (up to
  10000 was accepted before) now returns 1000 and a `nextCursor`.
- The console's Audit reports page steps through a report's pages and
  downloads each with its `.sig`, named as the CLI names pages.
- Cost-ledger entries booked from a cut-off model call's reservation are
  marked `estimated` (migration 122). Daily reconciliation keeps the estimated
  share per day (`ledger_estimated_usd`) and counts a bill below the ledger by
  no more than that share, within tolerance, as a match.
- Retired export-signing keys (`PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE`)
  are served with their key ids from `GET /api/evidence/signing-keys`, and
  `evidence verify` picks the key by the id in the signature, so exports signed
  before a rotation still verify; an unknown key id fails. `evidence export`
  pages through every record, one signed file per page chained by cursor.
- The web console, SDK and CLI retry a 503 `DATABASE_BUSY` after the server's
  `Retry-After`, a bounded number of times, when sending again cannot do
  anything twice: GET, PUT and DELETE, a POST deduplicated by idempotency key,
  or any request the server says it kept nothing of (`nothingKept`).
- The eval run page offers Resume on an interrupted external run, asking for
  the agent endpoint again since it is never stored. A release evaluation that
  cannot be continued says why in `freshStartReason` (202 body and log).
- A playground run or sweep whose stored endpoint key can no longer be read
  answers 409 `PLAYGROUND_KEY_UNAVAILABLE` instead of 502 `PROVIDER_ERROR`, makes
  no model call, and the playground page asks for the key again.
- `POST /api/eval-runs/:id/resume` (body `{ getActualUrl }`) resumes an
  interrupted external eval run as a new run that scores only the cases left,
  answering like `POST /api/eval/run`; the two are linked by `EvalRun.resumedFrom`
  and `resumedAs`. A suite run whose trials a caller supplied keeps them (up to
  2 MiB) until it ends for good, so once interrupted it resumes from the trials
  it graded (migration 118).
- A playground run's prompt and answer are visible only to the member who
  asked for it or an admin: `GET /api/model-tasks/:jobId` answers 404 to
  anyone else.
- Playground runs and sweeps are durable jobs (`playground-complete`,
  `playground-sweep`): they show progress, can be cancelled by their starter or
  an admin (aborting the model call in flight), survive a restart and are found
  again after a reload. Under `Prefer: respond-async`, `POST /api/playground/complete`
  and `/sweep` answer 202 with the job to follow at `/api/model-tasks/:jobId`.
- Compliance exports (`GET /api/evidence/export`, `GET /api/audit/report`)
  carry a detached Ed25519 signature when `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE`
  is set, in the `x-promptsheon-signature`, `x-promptsheon-signature-key-id` and
  `x-promptsheon-signature-algorithm` headers. `GET /api/evidence/signing-key`
  serves the public key (404 `EXPORT_SIGNING_DISABLED` without one). The CLI
  gains `evidence export <file>` (it removes a stale `<file>.sig` when the export
  is unsigned), `evidence signing-key` and `evidence verify <file> <key.pem> [sig]`,
  which exits 10 `SIGNATURE_INVALID` on tampering.
- CI fails on high or critical production dependency advisories. The review is
  `docs/operations/dependency-review.md`; the migration rollback procedure is
  `docs/operations/migration-rollback.md`.
- `GET /api/model-tasks/latest?tasks=…`, `GET /api/model-tasks/:jobId` and
  `POST /api/model-tasks/:jobId/cancel`: follow a compile or curation (its
  model calls and spend so far, then its result or failure) and cancel it, for
  the member who asked or an admin. A task that runs out of time is recorded as
  a decision with what it spent.
- `POST /api/executions` answers 202 with the run under
  `Prefer: respond-async`; `GET /api/executions/:id/run`,
  `GET /api/executions/latest-run?manifestHash=…` and
  `POST /api/executions/:id/cancel` follow, pick up and cancel a run or replay
  (starter or admin). The editor's preview, the execution page's replay, the
  compiler page and the curate form use them: they show progress, offer cancel
  and pick the newest job back up after a reload.
- Cancel for goal evolutions (`POST /api/manifests/:hash/evolutions/:jobId/cancel`,
  with `GET /api/manifests/:hash/evolutions/latest`) and self-evolve cycles
  (`POST /api/capabilities/:id/self-evolve/cycles/:cycleId/cancel`), for the
  member who started them or an admin, from any server. The work stops within
  about a second, its executions and model calls in flight are aborted, and
  the spend is recorded in a decision; a cycle ends `cancelled`. Cancel
  buttons on the goal and self-evolve pages.
- `GET /v1/models` lists the models the OpenAI-compatible gateway serves.
- An interrupted suite run that executed a dataset's cases can be resumed
  from the trials it graded: `POST /api/eval-suites/:id/runs/:runId/resume`
  (the member who started it, or an admin) executes and grades only the cases
  left, and the run's progress shows a Resume button. Migration 112 records
  each such run's planned cases and which attempt owns it, so a server still
  working on an earlier attempt can no longer record or end the run. A run
  whose trials a caller supplied cannot be resumed (422
  `EVAL_RUN_NOT_RESUMABLE`): the trials it had not graded were never kept.
  Stored trial results now keep the hard graders that vetoed them, so a
  resumed run decides its pass as an unbroken one would.

### Fixed
- Onboarding, navigation, the project page and the welcome panel say what each first step creates and lead with describing an agent; Settings and the Traces cost tile speak plainly. Run preview takes the person's input and opens the trace of the run it made.
- A run without its own ceiling holds at most a share of each daily quota (`runCapPercent`, default 25%) and its hold is settled when it ends, so one run no longer blocks the rest of the day.
- A run of a manifest with no nodes fails saying nothing ran, instead of completing with an empty answer.
- A release's Approvals and Audit tabs name voters and actions and list each vote; the Roll back dialog names the release that takes over and records a reason. Repository files offer Edit this file. Traces name runs by capability and version, sort by cost, and show each span's share of the run's cost.
- An intent outcome that ended on a failed run explains the failure in one sentence (details, without server paths, behind a disclosure) and shows criteria that were never checked as "Not checked", not "Not met". Intent versions label example reviews briefly.
- A release page listed "Passing evaluation: required" but offered no way to
  evaluate and no link to the capability, and its title was the capability's
  UUID. It is now titled with the capability's name and version, links the
  capability ("Open <name>", and in Identity) and its "Evaluation runs", and
  has an "Evaluate release" action (the same evaluation the capability's
  Evaluations page starts, shared as `useEvaluateRelease`). It reads
  "Evaluating…" while the release's runs are running and reads the promotion
  checks again when they end.
- Each run on the Traces list was a link containing a "Copy hash" button, so
  clicking the row also pressed the button; when the browser refused the copy
  the page threw an unhandled rejection and showed nothing. The run's name is
  now the link, stretched over the row, and the copy button sits outside it
  (the Goals list had the same nesting and is fixed the same way).
  `HashChip` now reports a refused copy in a "Copy failed" toast that shows
  the full value.
- A spend, error-rate or latency alert's Traces link opened the whole trace
  list. It now opens the runs that started in the window the alert measured
  (`/app/traces?from=…&to=…`, from the alert's `windowSeconds` and firing
  time), with "Show every run" to widen it. `GET /api/traces` `fromTime` and
  `toTime` must now be UTC ISO-8601 instants (422 otherwise), the form runs'
  start times are stored and compared in.
- Pages named people and subjects by UUID. The approval page names the
  release's maker, and a merge request's subtitle its author (through `GET
  /api/users/:id`, readable by every member). `GET /api/eval-runs` rows now
  carry `capabilityId`, `capabilityName`, `releaseVersion`,
  `releaseEnvironment`, `datasetName` and `datasetSealed`, read in the same
  query, so the Eval runs list shows the release (linked) and the dataset
  with a "Sealed" marker, and a capability's Evaluations page shows each
  run's release version and dataset, telling a release evaluation's runs
  apart.
- A new dataset case's Inputs started as `{"question": ""}` whatever the
  agent reads. It now starts with the fields of the capability's newest
  manifest's input schema, else the fields of its latest run's inputs, each
  blank; with neither it starts empty and says what to write.
- An eval run's per-case results showed the agent's answer without the case.
  `GET /api/eval-runs/:id/results` now gives each result its `case`
  (`inputs`, `expected`, `description`; null once the case is removed), and
  the run page shows the case's description, input and expected answer next
  to the actual one. A sealed dataset's results, cases included, stay
  withheld from non-admins (403 `DATASET_SEALED`).
- Cost & analytics (`/app/admin/cost`) and the budget forecast showed no
  spend while the spend alerts reported it: their daily rollups were written
  only by `POST /api/analytics/rollups`, which no run called. The cost ledger
  now adds every model call it books to that day's rollup in the same
  transaction, so the page, the forecast, the caps and the spend alerts all
  count the same spend. Migration 135 rebuilds `capability_cost_rollups` per
  organization (`org_id`, billed-to `capability_id`, UTC `day`, `cost_usd`,
  `calls`), rolls up the spend still in `cost_ledger` (its last seven days),
  and drops the rows posted by hand. Spend of platform work (drafting intents,
  judging evaluations, ...) is listed under its agent's label.
  `GET /api/analytics/cost` rows are now `{ capabilityId, capabilityName,
  day, costMicros, calls }` (`executions` is replaced by `calls`, the model
  calls booked that day). `POST /api/analytics/rollups` is removed: spend
  reaches the rollups only by being booked. The page shows a loading state
  instead of "No rollups yet" while it loads, names capabilities, and no
  longer tells you to call the API.
- A request a provider cannot serve was sent up to 18 times: every 5xx,
  including 501 Not Implemented (how the record/replay server refuses a
  request it has no recording of), counted as transient, so the router
  retried it (`PROMPTSHEON_LLM_MAX_RETRIES` + 1 = 6 sends) and the durable run
  retried that (3 attempts). 501, 505, 506, 508, 510 and 511 are now the
  non-retryable `unsupported` kind, under one rule (`isTransientHttpStatus`)
  that the router, the durable worker and agent models share; agent models
  mark such a response `x-should-retry: false` so the vendor SDK does not
  resend it either. Such a request is sent once. 429, 529, 408 and every
  other 5xx are retried as before. A 425 is no longer retried by the durable
  worker, matching the router.
- Running a task from an intent sent a channel whose format declares JSON as
  a string, so the agent received the JSON again inside a JSON string
  (`{"new_review":"{\"review_id\":…}"}`). Such a channel now carries the
  value its text parses to; text that is not JSON is still sent as typed.
- `promptsheon release approve` and `promptsheon manifest scan` always failed:
  they called routes the server does not have. Approve now casts your
  maker-checker vote (`POST /api/releases/:id/approvals`); scan reads the
  manifest and scans it through `POST /api/manifests/validate`, storing
  nothing. A test now fails when the CLI or SDK calls a route the server does
  not register.
- "New eval run" on the eval runs page asks which capability to evaluate and
  opens its Evaluations page; it used to lead back to the capability
  registry, which linked to no evaluation.
- A release's Audit tab, and the audit log, show a transition's entry as soon
  as it is made; they kept their old entries until the page was reloaded.
- Accessibility: warning, success, info and destructive status text measured
  3.7–4.1:1 on its own pill tint in the light theme; the light tokens are
  darker so each holds 4.5:1 on tints of up to 20% (a unit test now checks
  both themes). Copy-hash chips are at least 24×24 px. A release card on
  the releases list is a link instead of a button holding the copy button
  (nested controls, and a hydration error). Eval runs, a capability's
  releases and audit entries each open from the keyboard, and a click on a
  control inside a table row no longer also opens the row.
- A release in review with every check met could not be moved on from the
  console. Its page now offers Approve release once the server's promotion
  checks pass, then Start canary and Activate as before; the checks it shows
  come from the server, so they no longer count the maker's vote, an
  editor's vote or a signature that does not verify.
- The Sign release dialog shows what to sign (message, manifest hash, exact
  signing time and digest) with OpenSSL and Node.js commands, picks the key
  from the organization's active signing keys, and posts the signature with
  the payload's own signing time. Before, it showed none of these and cut
  the signing time to the minute, so a signature over the exact time failed.
- The approval page shows what is being approved: the capability, a link to
  the release, the promotion checks, the release's evaluation runs and its
  manifest diff against the active release. A vote is confirmed with a toast.
- Merge request list rows open from the keyboard: each title is a link.
- An agent that answers in plain text could never pass evaluation, so its
  releases could never be promoted. The deterministic scorer compared the
  expected value as JSON (`"Paris"`, with quotes) with the raw answer
  (`Paris`). A JSON-string expected value now matches the plain-text answer
  equal to it; structured (object/array) expected values still compare as
  JSON. An expected value that is not JSON (`Paris`) is the expected answer
  text, in release evaluations, goal evolutions and suite reference
  transcripts alike, instead of failing every case with "expected value is
  not valid JSON" (this also broke every red-team regression case, whose
  expectation is prose).
- The datasets page unquoted a JSON-string expected value before sending it,
  so typing `"Paris"` stored `Paris`. It now sends the expected value as
  typed, labels it "Expected answer (text or JSON)", and checks that inputs
  are a JSON object before sending. The server refuses inputs that are not a
  JSON object when the case is added (422), not when it is first evaluated.
- Creating a sealed dataset answered with `sealed: false`.
- Cost & analytics always failed with "organization not found": it queried
  cost with the first workspace's id instead of the session's organization.
- Creating an eval suite appeared to do nothing: the console read the suite
  at the top of the `{ suite, version }` answer, treated the create as
  failed and showed nothing. It now confirms the new suite with a toast and
  shows a failed create's error under the form.
- Eval suites could be opened only by mouse; a suite's name is now a link.
- Manifest runs and goal evolutions did not record who started them, so their
  tokens and cost never reached the person's quota or the analytics
  leaderboard. A run's execution record was also attached by manifest hash,
  so identical manifests in different capabilities shared runs; it now
  records the version of the release it ran.
- Filing the same mutation proposal twice made `POST /api/mutation-proposals`
  answer 500. It now answers 409 `PROPOSAL_EXISTS`, with `proposalId` naming
  the proposal already filed, and files nothing.
- The preconditions page never showed or created a precondition: it sent a
  capability version id where the API takes the capability id. It also claimed
  a failing precondition blocks a call; nothing runs preconditions yet, and the
  page now says so.
- Four docs sidebar links led to pages that do not exist.
- The mutation proposals page failed to load once any proposal existed,
  because it required a field the server never sends, and one failed action
  showed its error under every proposal.
- A capability's executions page always said "No executions yet": it asked for
  runs by capability id where the API takes a version id. It now lists the
  runs of every version, newest first.
- `GET /api/traces/:id/scores` validated `page` and `pageSize` but returned
  every score of the run. It now returns that page, oldest first, with `total`
  the run's full score count (the first 50 without parameters), and the trace
  page pages through them.
- The trace page dropped every span more than one level below a root; nested
  spans now show at any depth.
- Cancelling an execution job did not record who cancelled it. The job now
  keeps the cancelling member, and `execution.cancelled` is audited in the same
  transaction; cancelling a job that already ended changes nothing.
- Creating and deleting a repository tag were not audited. Each now appends
  `repo.tag_create` or `repo.tag_delete`, naming the tag and the commit it
  pointed to, in the same transaction as the change.
- `POST /api/releases/:id/auto-rollback` answered 200 `no_action` for an
  unknown release or another organization's; it now answers 404 `NOT_FOUND`
  for both. `PUT /api/releases/:id/canary-rule` and `PUT .../canary` answered
  200 with a `null` body when the release stopped serving between lookup and
  write; they now answer 409 `INVALID_CANARY_STATE`.
- A merge-request comment could be only whitespace and name a path of any
  length. Bodies are stored trimmed, a blank one is refused (422), and review
  paths are limited to 1024 characters.
- `GET /api/traces/summary` answered `errors: null` instead of `0` for an
  organization with no runs in the window.
- Deleting a capability version a release used also deleted the release, its
  approvals and its signature, since releases cascade from their version; any
  editor could erase an active production release this way.
  `DELETE /api/capability-versions/:id` now refuses a version a release uses,
  by id or by capability and number (409 `VERSION_IN_USE`), and deletes
  nothing.
- A manual retention sweep's audit entry named the user `api` instead of the
  admin who ran it. Scheduled sweeps still record `system`.
- A partial update overwrote the fields it left out with their defaults:
  renaming a project or capability cleared its description, renaming a
  workspace cleared its organization label, and renaming an alert rule
  re-enabled it and reset its threshold, duration and window to 0. Fields left
  out of a `PUT` now keep their stored values.
- Adding, re-roling and removing an organization member, changing a
  repository's settings and writing an organization export were not audited.
  Each now appends an entry in the same transaction as the change; a refused
  entry keeps no change, and a refused export leaves no file.
- Promoting an existing organization member to admin failed with a 500. The
  role is now updated in place.
- The release page's audit tab was always empty. `GET /api/audit` now also
  filters by `resourceId`, and the page asks for the release's entries.
- A merge request could name a source branch that did not hold its commit, so
  reviewers approved work the branch never carried. Opening one now requires
  the source branch to exist and to carry the commit (422
  `SOURCE_COMMIT_NOT_ON_BRANCH`).
- The repository page could not save a change once a repository required
  approvals, because its default branch is then protected. The commit form now
  says the branch is protected and why, creates a branch, commits there and
  opens a merge request; the merge-request page shows approval progress, a
  Merge button and readable refusals. A new repository no longer needs a slug
  typed in: left empty, the server derives it from the name.
- Merging a merge request moved only the target branch's head: the merged
  files never reached the target, and a new branch started with no files even
  from a branch that had some, so the next merge replaced the target's files
  with that change's alone. Each commit now records its files (migration 131);
  a merge lands the reviewed commit's files on the target in the same
  transaction, and a new branch starts with its head commit's files. A merge
  into an unprotected branch holding staged, uncommitted files is refused
  (409 `TARGET_HAS_UNCOMMITTED_CHANGES`) instead of dropping them; staging on a
  protected branch is refused (409 `PROTECTED_BRANCH`), since it could never
  be committed; and a branch from a source branch that does not exist answers
  404 instead of starting empty.
- Changing organization settings was not audited, and the settings accepted
  key providers (AWS Secrets Manager, HashiCorp Vault, Doppler) that have no
  adapter and turning encryption at rest off, which the vault never honoured.
  Each change is now audited, and the settings refuse a provider other than
  `local` (422 `KMS_PROVIDER_UNAVAILABLE`) and turning encryption off (422
  `ENCRYPTION_ALWAYS_ON`).
- Listing and registering an organization's signing keys skipped the
  organization check when the request had no organization context. Both now
  answer 404 unless the caller belongs to that organization.
- Commit signing could never succeed: the sign route built the signed message
  from the caller and the server's clock, verification from the commit's
  author and stored time. Both now use the commit's ref and author and the
  signer's `signedAt`, which `signCommit` in the SDK now takes.
- `POST /api/releases` accepted any `capabilityVersionId`, including another
  organization's, and a foreign or missing one silently skipped the release's
  automatic red-team run. The id must now be the named capability's version
  (404 otherwise), and a red-team run that does not start is logged and
  audited.
- Organization export recorded a file it never wrote. It now writes the
  export (one JSON line per row, no ciphertext, mode 0600) and records the
  file's SHA-256.
- `GET /api/audit` loaded every audit entry of the organization to return
  one page. It now reads only the requested page.
- The approver count shown on a release and a manifest counted every approve
  vote, while the release gate counts only members who now hold approver or
  admin, so the screen could show two approvers for a release the gate
  refused. Both now use the gate's rule.
- Organization export answered 500 on every call: it filtered 19 tables by
  an `organization_id` column only two have, and would have included rows with
  no organization. Each table is now exported by its own organization column
  or its parent chain, rows without an organization never appear, and vault
  ciphertext is left out.
- Merging a merge request, opening one, creating a branch or tag, and
  committing with parents accepted any commit id, including another
  organization's, so a caller could point their branch at a commit they cannot
  read. Each now requires the commit to be in the same repository and answers
  404 otherwise.
- `GET /api/audit/verify` is public and re-hashed every audit row of every
  organization on each call, so anonymous callers could tie up the server, and
  a broken chain named the entry where it broke. Verification now runs once per
  chain head, and the broken entry is named only to its own organization.
- Verifying or signing a commit by its id answered differently for another
  organization's commit than for an unknown one, revealing that it existed and
  whether it was signed; both now answer 404 alike.
- A maker-checker vote counted whatever the voter's role, so votes editors
  cast before approvals were restricted, and votes of members since demoted
  or removed, still approved releases. Only votes of members who hold approver
  or admin now count.
- Editors could approve releases, cast the maker-checker votes, sign
  releases and commits, move a release to canary or active, change canary
  traffic and roll production back, so no approver was ever needed. These
  are now for approvers and admins; editors still create releases.
- Any organization's admin could create new organizations and reinstall the
  install-wide red-team seed packs; both are now for platform operators.
- Non-admins could read another member's user record, read trace scores and
  the score summary, add cost rollups that feed budget forecasts, and change a
  repository's review policy (minimum approvers); these are now admin-only,
  and per-capability cost needs an approver, as budgets do.
- Publishing an agent specification needed no role beyond editor, although
  the policy grants it to approvers; it now follows the policy.
- Audit entries carry what admin-only routes withhold (vault secret names,
  webhook URLs); entry details are now served to admins only, and webhook
  entries record only the target's origin, never the path or query that is
  often the hook's credential.
- A release's creator came from the request body, so its author could approve
  it; the creator is now the signed-in caller (a body `createdBy` is refused
  with 422), and a release whose creator is recorded nowhere cannot be
  approved.
- Any member could disable or delete their own user quota, and editors could
  change budgets; quotas are now admin-only and budgets follow the Cedar
  policy (approvers and admins).
- Per-member spend analytics were open to every member; the leaderboard and
  organization totals are admin-only, and a member may read only their own
  usage.
- Feature flags apply to the whole install but any organization's admin could
  change them; they are now for platform operators, and changes are filed in
  the operator organization's audit log.
- An API key's role was used as-is, so a member demoted from admin kept admin
  powers through an old admin key and could re-promote themselves. Every
  check now uses the lower of the key's role and the member's current role in
  the organization; a `reader` key is read-only even for an admin.
- An admin removed from, or demoted in, the operator organization could still
  replace the install-wide model provider with a surviving admin key; the
  operator check now requires current admin membership.
- An agent's SVID scope was never enforced, so any SVID could call any
  organization route. SVIDs now reach only the routes their scope lists (the
  `gateway` scope: the OpenAI-compatible gateway) and get 403
  `AGENT_SCOPE_FORBIDDEN` elsewhere.
- Install-wide settings were open to every organization's admin: `GET
  /api/settings/:key` served the server's environment (its JWT signing secret,
  SCIM and metrics tokens, provider keys), and `PUT /api/settings` or `POST
  /api/bootstrap/llm` could point every tenant's model calls, with the
  platform's key or a key read from another organization's vault, at any
  public host. Settings and the provider are now for platform operators only
  (`PROMPTSHEON_OPERATOR_ORG_ID`, or the organization that onboarded the
  install when it is unset); the routes serve only saved values, refuse
  provider keys with `SECRET_SETTING`, and a key reference is followed only
  to the platform's own secret. Operators of an install that ran with other
  organizations' admins should rotate the JWT secret, provider keys and the
  SCIM and metrics tokens.
- After onboarding, `GET /api/bootstrap/admin` and `/api/bootstrap/status`
  no longer give anonymous callers the first admin's identity or the
  provider.
- Agent-path model calls followed redirects, replaying the key and prompt to
  any host, and connected to configured endpoints without the outbound
  policy; they now refuse redirects and use the policy-pinned dispatcher, as
  router calls to configured endpoints now do too, so DNS rebinding cannot
  reach a private address.
- A logged error's message went to the log unredacted; logged errors now
  keep a redacted message and stack.
- An admin could revoke another organization's key, add another tenant's
  user to their organization or a team, or change the global role of a user
  homed elsewhere; SCIM linked an existing user of any organization by email
  (now 409 `SCIM_UNIQUENESS`); an agent's SVID listed every organization.
  Each now stays inside the caller's organization.
- Audit entries were filed under the actor's home organization, so a
  multi-organization member's actions appeared in the wrong organization's
  log and report. Entries now record the organization they were made in
  (migration 126 backfills existing rows).
- The browser kept the previous user's cached data after sign-out and
  restored a session under the first admin's identity rather than the
  entered key's; the query cache now clears whenever the identity changes.
- When rows share a millisecond timestamp, the newest or oldest row is chosen
  by insertion order instead of by random UUID or arbitrarily: the latest
  organization for system sessions, decision history, the replay a run
  recorded, the active release a canary rolls back to (which had no
  tiebreak), the trace run attached to an execution, the first admin, and the
  organization a user joined first.
- Durable job claims are first in, first out across queued jobs and expired
  leases: a lease that expired on a job enqueued earlier in the same
  millisecond is no longer passed over for a queued job.
- An intent rebuilt within the same millisecond could serve outcomes from the
  older build: builds were ordered by timestamp with a random-id tiebreak.
  Ties now break on insertion order. This was the cause of an intermittent
  `intent-builds` test failure.
- Red status pills (rejected, error) meet WCAG AA contrast in the light theme.
- The audit drawer's "Run chain verification" control is a single link, not a
  link nested in a button.
- Browser accessibility scans wait for finite transitions to settle, so they
  no longer measure a button mid-fade.
- A node whose drift review reaches no verdict (the reviewer fails, its saved
  tool calls cannot be unsealed, or the vault key is gone) holds back
  everything downstream of it, on the first run and on resume, instead of
  letting dependents run unchecked. Independent branches finish, then the run
  pauses with "review of node X reached no verdict", sends a `review_failed`
  alert, and reviews the node again on every resume.
- An objection from a resumed run's review of a replayed node no longer
  cancels independent nodes in flight, which then re-ran and paid twice. It
  holds only the reviewed node's downstream.
- An agent model on the custom provider no longer sends the server's vendor
  settings from the environment to the custom host. The Anthropic and OpenAI
  SDKs add `ANTHROPIC_CUSTOM_HEADERS` / `OPENAI_CUSTOM_HEADERS` headers and
  the OpenAI organization and project to every request, whatever the host;
  custom endpoints now get none of them except `anthropic-version`.
- Agent nodes on the `anthropic` or `openai` provider no longer send that
  vendor's key to a custom provider's base URL. A custom base saved once was
  used by every provider, through a per-node `model.provider` override or
  after switching the default provider back. Agent models and the gateway now
  pick each provider's base the same way: request override, that provider's
  configured base, its own environment variable, then the vendor API.
- With both `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` set, OpenAI agent models
  used the Anthropic base; each provider now uses its own variable.
- A gateway or playground request naming its own `baseUrl` without an
  `apiKey` no longer sends the server's stored or environment key to that
  URL; it is refused before any network call.
- `GET /api/search` reads only the caller's organization's rows and answers
  401 `NO_ORG_CONTEXT` without an organization. Migration 125 rebuilds
  `search_index` with an `organization_id` column; rows written before it
  named no organization and are dropped (nothing wrote the index yet).
- `GET /api/vault/secrets` is admin-only, as the vault docs say; other members
  get 403 `FORBIDDEN`.
- Only a platform operator can list or rotate the vault key (`GET
  /api/vault/keys`, `POST /api/vault/keys/rotate`). The key encrypts every
  organization's secrets, yet any organization's admin could read the keyring
  and rotate it, re-encrypting other tenants' secrets; other admins now get
  `403 OPERATOR_ONLY`.
- Vault secret, cost and export routes refuse a request with no organization
  context instead of serving any organization's data. No current request path
  reached this.
- A node's tool calls, kept in its checkpoint for a resumed review, are sealed
  with the vault key instead of kept in plain text, and erased once the
  verdict is marked and once the run ends for good (completed, failed,
  cancelled or timed out; a partially completed run can still resume). With
  the key unavailable the review counts as failed. Migration 124 removes
  plain-text calls from ended runs and marks those in runs that may still
  resume, so their reviews fail rather than pass with nothing to check.
- The firewall sidecar and the restore drill migrate with the validated
  `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` instead of a fixed two-minute wait,
  refusing a bad value before opening a database. The firewall sidecar
  refuses a `PROMPTSHEON_FIREWALL_PORT` outside 1 to 65535 instead of quietly
  listening on 9090.
- The replication daemon closes its file replica's connection when it stops.
- The migration-lock docs no longer say that running out of the wait
  migrates nothing: batches committed earlier in the same boot stay applied.
- Agent models on the custom provider refuse to run without a custom key, as
  the gateway does, so the Anthropic SDK can no longer send the server's
  `ANTHROPIC_API_KEY` or a credential profile to the custom host.
- Agent models call a custom endpoint with the same protocol, URL and key
  header as the gateway: an endpoint neither Azure nor Anthropic-style gets
  OpenAI Chat Completions, and an Anthropic-style one gets its key as
  `x-api-key`.
- An Anthropic base URL ending in `/v1` no longer becomes `/v1/v1/messages`
  on the agent path.
- Azure detection wins over a host name mentioning Anthropic or MiniMax, the
  deployment path matches in any letter case, and an Azure base set only in
  `OPENAI_BASE_URL` is recognised by agent models.
- The evidence page's export alert includes the server's message, so a
  database still busy after the client's retries, or a signature naming no
  key, is no longer hidden behind "could not be generated".
- The shared query error view says the API is unavailable only when there is
  no answer or a 5xx other than `DATABASE_BUSY`; otherwise it shows the
  message. An answer the client refused is not re-read.
- Progress bars pass their value to assistive technology
  (`aria-valuenow`), and the capability eval list's score bars are named.
- The fault run's read-only database scenario restarts the server for real
  and requires a non-zero exit; before, it passed without the server ever
  running.
- The fault run's SIGKILL scenario uses the 30 s default lease and finishes
  in about 30 s instead of 5 minutes, and the report's lease finding is
  corrected.
- `FAULT_ONLY` subset runs no longer overwrite the published fault results;
  they print their checks to a temp directory, and an unknown scenario name
  stops the run.
- The replication daemon migrates a file replica with
  `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS`, validated as the server validates
  it, closes the replica if migrating fails, and refuses a bad
  `PROMPTSHEON_REPLICA_INTERVAL_MS`.
- A node reviewed on resume is reviewed with the tool calls it made, saved in
  its checkpoint until its verdict is marked, so a node that drifted only
  through tool use (such as sending an email) no longer passes a resume
  review.
- Replayed reviews no longer hold up the whole run: a node waiting for review
  holds back only what depends on it, directly or further down the chain,
  and independent branches proceed. A review that throws leaves no mark and
  is retried on the next resume, so an outage never counts as a pass.
- A scheduled vault purge is recorded on the audit hash chain instead of as a
  raw row outside it, so chain verification holds after a purge is queued.
- SCIM user PATCH, vault key rotation, vault secret writes (by name only),
  release signing, release overlays and organization retention changes now
  record an audit entry, committed with the change.
- A vault key rotation and the re-encryption of stored secrets commit
  together, so a refused re-encrypt keeps neither the new key nor any moved
  secret.
- Azure OpenAI endpoints, recognised by host (`*.openai.azure.com`,
  `*.cognitiveservices.azure.com`, `*.services.ai.azure.com`) or an
  `/openai/deployments/<name>` path, get their key in the `api-key` header
  instead of `Authorization: Bearer`: completions, streams, the gateway
  upstream, the playground's custom endpoint and connection tests. Azure agent
  models never send a Bearer header, so a server's own OpenAI key cannot reach
  a custom Azure endpoint.
- Agent models keep a base URL's query (such as Azure's `api-version`) by
  passing it to the provider SDK as a default query; a custom Azure endpoint
  gets an OpenAI Chat Completions model.
- A custom endpoint counts as Anthropic-style only when its host or path names
  Anthropic or MiniMax, not its query.
- The SDK's framework integrations build the gateway URL with the URL API,
  keeping a path prefix and a query and never sending a fragment.
- The eval run page shows a loading state, or the purged state, while results
  load after a resume or a retention purge, instead of "0 of N".
- Every page of a paged audit report downloads under page 1's date, so pages
  stepped through across midnight UTC keep one name.
- Requests that create or change something and audit it commit the change
  and its audit entry together: outgoing and incoming webhooks (create, rotate
  secret), teams and members, OIDC configuration, SCIM provisioning, users,
  admin bootstrap, releases (create, transition, rollback), manifest votes,
  inbox decisions, red-team acknowledgements, manual retention sweeps and
  settled autonomy decisions. A refused secret rotation leaves the old secret
  in force, and two concurrent bootstraps can no longer both create an admin.
- Re-encrypting the vault after a key rotation reads and rewrites the secrets
  in one immediate transaction, so a secret another server process sets
  meanwhile is no longer overwritten with the value it replaced.
- A drift review running when its run halts, is cancelled or times out is
  aborted with the run, and a verdict arriving afterwards never pauses a run
  that already stopped. Of two nodes objecting at once, the one whose
  objection does not pause the run is reviewed again on resume.
- A gated agent's model call (such as a drift review) cut off by a cancel is
  booked at its reservation as estimated spend instead of as free.
- A node that completed while its run was paused, halting or crashing, or
  whose review failed, is reviewed when the run resumes, before its
  dependents run.
- A provider base URL with a query (such as Azure OpenAI's `?api-version=`)
  gets the API path added to its path instead of after the query; the query
  is kept and a fragment is never sent. This covers completions, streams and
  connection tests for OpenAI, Anthropic and custom endpoints. An Azure
  deployment URL (`…/openai/deployments/<name>`) is called without an
  inserted `/v1`, and a base already ending in `/v1` no longer gets
  `/v1/v1`.
- Gateway calls whose provider reported no usage, or reported estimated usage
  (Bedrock streams), are booked in the cost ledger as estimated spend.
- Console evidence export and audit report downloads are retried after a 503
  `DATABASE_BUSY` like other GETs, and show the server's error message
  instead of a generic failure.
- The fault run's database-lock scenario expects the current contract: 503
  `DATABASE_BUSY` with `Retry-After: 1` and `nothingKept: true` within the
  250 ms busy timeout plus 1 s, and no row kept.
- A request refused with `503 DATABASE_BUSY` after paying for a model call no
  longer says `nothingKept: true`, so a client does not pay for the call
  twice; model calls are counted per request, including ones started without
  being awaited.
- Every PUT and DELETE keeps its change and its audit entry in one
  transaction: API keys, webhooks, incoming webhooks and their secrets, team
  and SCIM members, feature flags, agent memories, user roles, release canary
  changes, and autonomy settings with their decisions. A refused write keeps
  neither, so a client's retry makes the change and audits it once, instead
  of answering 404 for a change already made.
- An audit entry and the chain head that points at it are written together,
  so a refused append cannot break chain verification.
- A multi-page `promptsheon evidence export` that fails partway no longer
  leaves new pages beside an earlier, longer export's later pages: pages are
  written to a temporary folder beside the file and moved into place only
  after every page arrives.
- The retention sweep no longer deletes the results, graded trials or
  supplied trials of a run that is still running, or marks it purged; a
  resumed suite run keeps its original start time, so one resumed near the
  horizon could lose what it had scored. A run is swept at the first sweep
  after it ends.
- A release evaluation that starts afresh because a finished run recorded no
  plan and retention deleted its results says so, instead of saying the
  dataset gained cases.
- When two servers race to continue a cut-short release evaluation, the loser
  re-reads it: `409 EVALUATION_ENDED` if the winner already finished it,
  `EVALUATION_RUNNING` while it runs, a continuation of the winner's if that
  was cut short too, and a fresh start with `freshStartReason` if retention
  purged it between the read and the claim (previously `409
  EVALUATION_RUNNING`). A scheduled evaluation records the ended case as
  skipped at no cost.
- A run paused for a person (a drift review, or waiting for tool access)
  records the nodes it interrupted as cancelled ("execution paused") rather
  than failed, publishes no `node_failed` for them, and re-runs them on
  resume.
- A run that fails and halts its other nodes no longer starts a drift review
  of a node that completes after the failure, so it does not wait on a review
  it cannot cancel.
- A playground endpoint URL carrying a query or fragment (such as
  `?api-key=…`) is no longer kept in plain text: the whole URL is sealed with
  the endpoint key while the job may run and erased with it once it ends,
  leaving only the origin and path. The persistent LLM response cache keeps
  only an endpoint's origin and path too. Migration 121 erases sealed keys and
  URLs, and any query kept in plain text, from jobs that had already ended and
  from cached responses.
- Rotating the vault key (`POST /api/vault/keys/rotate`) no longer leaves
  stored secrets unreadable: each secret records the key that sealed it and is
  re-encrypted by the rotation. Secrets stored before this are still read and
  move on the next rotation. `GET /api/vault/secrets` shows the key's
  fingerprint rather than a hash of the secret's value.
- The evidence timeline's "Load older records" paged by timestamp and could skip
  records sharing one across a page break; it now pages by the server's cursor.
- Evidence and compliance events a brief database lock refused were dropped;
  they are now retried in order from a bounded queue (counted in
  `promptsheon_evidence_busy_retries_total`), and a burst of critical events at
  capacity during a lock blocks the event loop at most once.
- Two servers starting at once could both apply the same migrations. The
  migration run now takes an exclusive lock, so the second waits and finds
  nothing pending.
- Retention also covers suite runs' kept trials and trial results in the SOC 2
  control description.
- A model call a cancel or time limit cuts off is now booked at its reservation
  in the cost-cap ledger too, so an organization's cap is not under-counted, and
  the tool-loop path counts it like the direct path. A run that fails while
  sibling nodes are still running waits for them to stop before it reports its
  spend, so the report covers every node.
- Rotating the vault key (`POST /api/vault/keys/rotate`) always failed: the
  new key was made active before the old one was retired. Values sealed under
  the retired key still read back.
- A lease renewal or ownership check that hit a locked database aborted a live
  job; it is retried on the next heartbeat, and the job is given up only once a
  whole lease passes without renewal. A job's completion, failure, requeue or
  pause that hit a locked database was dropped, so the job ran again; these
  writes are retried for about 3 s.
- An Architect dev case a shutdown interrupts continues from the attempt it was
  on, and what the interrupted attempt spent counts toward the case and the
  evaluation's cap.
- A Steward run stopped by a cancel or time limit, or failing without a trace,
  is charged what it spent instead of its whole budget: settled spend plus the
  reservation of any call still in flight or cut off by the stop. A run whose
  spend is unknown, or that is paused, is still charged its whole budget.
- Cancelling a goal evolution queued before its starter was recorded (admins
  only) is recorded as the cancelling admin's decision, with what it spent.
- Interrupted external runs and release evaluations started again from the
  first case, re-executing and re-charging cases they had already scored.
- Raised the floors of proxy-addr (critical GHSA-jqcg-44mw-7w3h), body-parser,
  fast-uri and qs, each within its parents' major version.
- The air-gap guide described a failed migration and the audit report wrongly.
- An editor preview picked up after a reload now ends as one started there
  does: it shows the outcome toast and opens its traces, or says it failed,
  rather than disappearing. The compiler's mode switch says which mode is
  selected to assistive technology (`aria-pressed`), not by colour alone.
- Replays book their model spend to the execution's organization (before, to
  `unknown`), and are subject to its grants and drift review like any run.
- A replay whose outputs match the original is recorded `completed`: the diff
  compared stored node results with strings, so every replay read `diverged`.
- `PUT /api/settings/llm.baseUrl` checks the URL against the outbound URL
  policy, as onboarding does: the provider key is sent there.
- The Vercel AI SDK adapter's stream no longer fails on its second read.
- An Architect run or intent outcome that hits the worker's time limit is now
  recorded as a decision, once, by the server whose attempt ended it, with
  what it spent: `intent.outcome.timed-out`, or the Architect step under way
  with evidence outcome `timed-out`.
- A scheduled release evaluation's decision record now carries what its judge
  model calls cost as well as its executions, so the autonomy spend cap counts
  both.
- The projects, capabilities, releases, repositories, merge requests and
  schedules pages always showed the organization's first workspace, whatever
  was chosen in the sidebar. They now show the workspace chosen there (or the
  one last opened), and the choice is kept across reloads.
- The schedules page listed every workspace's schedules under the selected
  workspace's name and offered every workspace's releases, which the server
  then refused. It now lists and offers only the selected workspace's.
- An audit replica never served `/api/audit/ingest`: the server did not pass
  `PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN` to its routes, and the auth
  middleware would have rejected the replicator's token as an unknown API key.
  Both are fixed; the replication routes still check the token themselves.

### Security
- Preconditions run without a shell, as an argv: `POST`/`PUT
  /api/preconditions` take `argv` or a `command` line split once by a strict
  tokenizer that refuses unquoted shell syntax, `$`/backquote inside double
  quotes and control characters (`422 INVALID_COMMAND`). The program gets an
  environment built from nothing (`PATH=/usr/bin:/bin`, `HOME` and `TMPDIR` at
  a fresh empty working directory removed afterwards, `LANG`/`LC_ALL=C`; no API
  key, vault key, JWT secret or database path), no stdin, and its own process
  group, killed on timeout or excess output. An enabled precondition must
  name an operator-allowed program (`422 EXECUTABLE_NOT_ALLOWED`).
- Creating, changing, switching and deleting a precondition is for admins
  only (editors and approvers could), and each change is audited
  (`precondition.create`, `.update` with before and after, `.delete`) in the
  same transaction.
- Goal evolutions were not checked against the per-user quota when queued,
  and manifest runs reserved nothing while running, so concurrent runs could
  overshoot a person's daily tokens or cost. Evolutions now answer 429
  `USER_QUOTA_EXCEEDED` past the quota, and manifest runs and replays hold the
  person's remaining allowance while they run, released once when they end.
- The per-user daily quota was never checked for manifest runs:
  `POST /api/executions` and `POST /api/executions/:id/replay` queued runs for
  a person already past their runs, tokens or cost. Both now answer 429
  `USER_QUOTA_EXCEEDED` and queue nothing.
- Review-queue rows for a sealed dataset's run that were queued before such
  runs were kept out of the queue were still listed to every member by
  `GET /api/human-review` and, with the trial's output, by a suite's
  calibration queue. Both now leave out every trial of a run on a sealed
  dataset, or on one no longer found.
- Sealed datasets still leaked through three paths. A suite run on a sealed
  dataset returned every trial, with the held-out expected answer, to any
  member, and its trials could be queued for labelling; the agent-facing
  `platform.evals.results` tool listed which held-out cases failed; and a
  red-team campaign with no task took a sealed case and wrote it into the open
  red-team regression cases. Non-admins now get a sealed suite run's scores
  with its trials withheld (`resultsWithheld: true`), sealed trials are never
  queued for labelling, the tool returns scores only, and red-team tasks skip
  sealed datasets.
- `PROMPTSHEON_SCIM_TOKEN` accepted any length although it alone can
  provision admins. **The server now refuses to start with a SCIM token
  shorter than 32 characters**; generate one with `openssl rand -hex 32`.
- The vault's keys were stored unencrypted in the same database as the
  secrets they protect, and every install began sealing secrets with a key
  derived from a constant in the source, so the database file or any backup
  opened every stored secret (model provider keys, OIDC client secrets). Each
  key is now wrapped under a master key from `PROMPTSHEON_VAULT_MASTER_KEY`,
  which production requires, and the database refuses an unwrapped key. On
  first start, existing keys are wrapped and everything the source-derived key
  encrypted is moved to a fresh key; a wrong master key stops startup before
  anything is written. To rotate the master key, start once with the old one
  in `PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY`. **Production now refuses to
  start without `PROMPTSHEON_VAULT_MASTER_KEY`** (`openssl rand -hex 32`).
- Event streams had no connection limit, so one key could exhaust the
  server's file descriptors. Each principal may hold 16 open streams and the
  server 512 (`PROMPTSHEON_SSE_MAX_CONNECTIONS_PER_PRINCIPAL`,
  `PROMPTSHEON_SSE_MAX_CONNECTIONS`); past that a stream answers 429
  `TOO_MANY_STREAMS`.
- Removing or demoting an organization's last admin was allowed, and if the
  install's only admin demoted themselves, onboarding reopened, so anyone
  could replace the install-wide model provider and create a new admin. The
  last admin can no longer be removed or demoted (409 `LAST_ADMIN`), and
  onboarding is a one-way flag set when the first admin is created.
- Email addresses were unique across all organizations, so any tenant admin
  could learn whether an address was registered with another tenant (500
  versus 201) and claim it first. Addresses are now unique per organization;
  a duplicate answers 409 `USER_EXISTS`.
- With authentication on, SCIM accepted the guessable `dev-scim-token`
  whenever `NODE_ENV` was not `production`. SCIM now requires
  `PROMPTSHEON_SCIM_TOKEN` whenever authentication is on and SCIM is
  configured.
- An admin could mint an API key for another member and act as them, for
  example to cast both maker-checker approvals on a release. Keys are now
  issued only to the caller, and API key responses no longer include the key
  hash.
- Merge-request review was advisory. A merged or closed request could be
  merged again; the merge could land any commit rather than the reviewed one;
  `reject` votes did not block; anyone's vote counted; a missing target branch
  was marked merged; and contributors could commit straight to the default
  branch, so `minApprovers` and `requireSignedReleases` protected nothing.
  A merge now lands exactly the reviewed source commit, fast-forward only,
  once; it needs the required approvals from current approvers or admins other
  than the author, and a change request from one of them blocks it. While a
  repository requires approvals or signed releases, its default and protected
  branches move only through a merge, and a merged or tagged commit must carry
  a valid signature when signed releases are required.
- Sealed (held-out) datasets leaked to editors: an eval run on a sealed
  dataset sent every held-out input to a caller-supplied URL and returned a
  per-case pass bit that revealed the expected answers. Eval runs against a
  caller's endpoint now refuse sealed datasets (422 `DATASET_SEALED`), and
  per-case results of a run on a sealed dataset are for admins only; the
  score stays visible.
- API responses and web pages now carry `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, a `Content-Security-Policy` and a
  `Referrer-Policy`; API responses are `Cache-Control: no-store` unless a
  route sets its own. An authenticated OWASP ZAP scan of the API found the
  missing `nosniff` header.
- Any editor could freeze the server for every tenant with a regular
  expression in an eval grader or a manifest guardrail: a pattern such as
  `.*.*.*z` passed the safety screen and took minutes on a 1,000-character
  answer, on the event loop. Every user-supplied pattern now runs with a
  100 ms limit per match and a total budget per eval run (2 s), guardrail
  check (500 ms) and execution (2 s); a timed-out grader fails the trial with
  the reason, and a timed-out guardrail blocks or warns as configured. The
  screen also refuses adjacent unbounded wildcards.
- Repository methods that read or changed a tenant's rows by id alone, with
  no production caller, are deleted, along with the generic `BaseRepo` lookups
  every repository inherited; the remaining unscoped statements are each
  reviewed in the tenant-schema check. Deactivating a signing key without an
  organization context is refused rather than falling back to an unscoped
  update.
- Every route now declares who may call it in one table,
  `packages/server/src/policy/access-matrix.ts`, and a gate enforces it on
  every request before the route's own checks run. The server refuses to
  start with a route the table does not list, and a generated test calls
  every route as each role, as an operator, and with no credential. This
  replaces the viewer-only write guard.
- Server logs redacted credentials only at a fixed list of paths, so a key at
  the top level of a log line, deeper than two levels, under `set-cookie`,
  `proxy-authorization` or an OAuth token name, or inside a message, was
  written as is; the firewall sidecar redacted nothing. Every log line's fields
  and message now go through the telemetry redactor, which matches credential
  names at any depth and credential shapes such as `sk-` keys in free text,
  and the firewall uses the same logger settings.
- Repository, branch, tag, contents, commit and merge-request routes served
  any organization's repositories to a caller without a member context,
  which included every agent (SVID) credential: the lookup fell back to an
  unscoped query. They are now always scoped to the caller's organization,
  an agent's included, and refuse a caller without one. The API-key list and
  revoke routes no longer fall back to every tenant's keys either.
- `POST /api/bootstrap/llm` and `/api/bootstrap/validate-llm` were open to
  anyone after onboarding, so a caller who could reach the server could
  replace its model provider and key, or make it probe arbitrary model
  endpoints. Once an admin exists, both now require an admin's key
  (401 anonymously, 403 for other roles); first-run onboarding is unchanged.

### Added
- Autonomy: each organization chooses whether a scheduled canary rotation (a
  traffic raise, or the promotion at full traffic) also needs the Auto-promote
  level (migration 111; off by default, so the schedule alone is enough, as
  before). `PUT /api/autonomy` takes `canaryRotationNeedsAutoPromote`; leaving
  it out keeps the current choice. A rotation it refuses changes nothing and
  waits for the next run. Rollbacks are never refused.
- Intents: `POST /api/intents` turns a request for an agent into an intent
  spec (goal, users, inputs and outputs, Given/When/Then criteria, non-goals,
  constraints, permissions, rated assumptions, examples, budget, autonomy),
  with a restatement and one question per open assumption that would change
  the build. Answer the questions (`/answers`), accept, reject or correct the
  examples (`/examples/:exampleId`) and confirm the result (`/confirm`); each
  step makes a new content-addressed version (`/versions`), names the version
  it was made from, and fails with 409 on a stale one. Confirmation is refused
  while open questions, unreviewed examples or missing criteria remain.
- Intent plans: `POST /api/intents/:id/plan` plans the agents for an intent's
  confirmed version (migration 093) and `GET /api/intents/:id/plan` reads the
  newest plan back, marked out of date once a later version is confirmed. One
  agent is the default; each further agent states why it is separate. The
  user's accepted and corrected examples become the test cases, a fixed share
  of them sealed so the planner never sees them, and the intent's permissions
  become grant requests. A design Claude cannot repair fails with 422
  `PLAN_FAILED` and its reason rather than a made-up plan.
- Intent builds: `POST /api/intents/:id/builds` turns the plan of an intent's
  confirmed version into a capability version in a project of the intent's
  workspace (migration 094), in one transaction that the prompt scanner can
  stop. The manifest records the intent version in its metadata; the plan's
  dev cases become a dataset the manifest evaluates on, and its sealed cases a
  separate dataset marked `sealed`, which the goal evolver refuses to read.
  `GET /api/intents/:id/builds` lists each build with its releases and marks
  builds of an older version out of date. The intent's permissions become
  access requests that an admin or approver other than the builder grants or
  denies (`POST /api/intents/:id/grants/:grantId`).
- The Intents page (under Build) takes a request through drafting, questions,
  example review, confirmation, planning and building in the browser.
- `GET /api/admin/schema` reports, to admins only, the database's schema
  version, the version the running server serves, and whether they match.
- Prompt-cache report per capability. The cost ledger now keeps each call's
  prompt tokens and cache reads and writes (migration 091), and
  `GET /api/analytics/prompt-cache?days=1..7` reports each capability's hit
  rate for the caller's organization.
- Score drift alerts on scheduled evaluations. A scheduled run scoring more
  than 0.1 below the median of the release's last five runs on the same
  dataset is logged as a warning and reported to the organization as a
  `score_drift` status event, even while it still passes.
- Daily reconciliation of the cost ledger with the Anthropic bill. With
  `PROMPTSHEON_ANTHROPIC_ADMIN_KEY` set, the server reads each settled UTC
  day's cost from Anthropic's Usage and Cost Analytics API, compares it with
  the ledger, stores the result in `cost_reconciliations` (migration 090) and
  logs a warning when they disagree by more than $0.01 or 1%.
- LLM-judged evaluations vote. Each verdict combines
  `PROMPTSHEON_JUDGE_VOTES` independent judge calls (default 3) by majority,
  takes the median score of the majority, and reports how many calls agreed;
  a split vote is stated in the stored reasoning. Claude judges cannot be
  pinned with sampling parameters, so a single call could flip a release gate
  on a borderline output.
- Claude prompt caching. Every Strands agent call caches its tool
  definitions and system prompt, which calls made for the same purpose share;
  executor nodes with tools and the knowledge curator also cache the
  conversation so far, so each turn of a tool loop reads the earlier turns
  from the cache instead of paying for them again. One-turn calls do not cache
  their message, because nothing would read it back. Each executor
  `model.called` evidence entry now records `cacheReadTokens` and
  `cacheWriteTokens`, so the hit rate of every call is visible.
- `GET /api/executions/:id/events` streams a manifest run's events as
  Server-Sent Events, from the start or after the client's `Last-Event-ID`,
  and ends after the run's last event (also when the run died without one).
  Another organization's run reads as missing.
- `POST /api/manifests/:hash/evolve` with `Prefer: respond-async` answers
  202 with the evolution's job id and a `Location`, and
  `GET /api/manifests/:hash/evolutions/:jobId` reads its state and, once it
  ends, its result. Another organization's evolution reads as missing.
- Attempt history for durable execution jobs:
  `GET /api/workspaces/:workspaceId/execution-jobs/:id/attempts` lists each
  attempt with the worker that ran it, when it started and ended, and how it
  ended (`completed`, `failed`, `timed-out`, `retried`, `cancelled`,
  `lease-expired`) with its error. A retry used to overwrite the job's only
  error field, so why earlier attempts failed was lost (migration 085).
- Incoming webhooks per organization. An admin creates one for an agent in
  a workspace (`/api/incoming-webhooks`, and the Webhooks page) and gets a
  signing secret once; it is kept in the organization's vault and can be
  rotated. A signed delivery to `POST /api/webhooks/incoming/:id` needs no
  API key, enqueues the agent as a durable execution job with the mapped
  payload as inputs, and is recorded; a replayed signature is refused across
  restarts. Deliveries are kept for 30 days (migration 081).
- Organization knowledge: revisioned concepts stored as Open Knowledge Format
  bundles with a typed ontology (aliases, relations), trust tiers, review and
  freshness rules. Drafts stay hidden from agents until reviewed; authoring is
  not review. Agents pull knowledge through tools, search ranks with
  organization-local BM25F statistics, a curation agent turns documents into
  drafts, and the console has a knowledge page. `promptsheon knowledge export`
  and `knowledge import` move a bundle to and from a directory; six eval cases
  measure whether agents answer from it.
- Executor: each node records its tool calls and results, and release
  evaluation and goal evolution give them to trajectory judges.
- `eval` and `release-rotation` schedules, signing-key and data-retention
  settings pages, and `model.called` evidence for every tool-loop model call.
- Self-evolve cycles: a capability's active release is measured against its
  dataset and minimum score, and the goal evolver files a mutation proposal for
  a revision that beats it on held-out cases. Nothing activates automatically.
  Endpoints `POST /api/capabilities/:id/self-evolve/run`,
  `GET /api/capabilities/:id/self-evolve` and `.../self-evolve/cycles`;
  refusal codes `SELF_EVOLVE_DISABLED`, `_IN_PROGRESS`, `_COOLDOWN`,
  `_REVISION_LIMIT`, `_NO_ACTIVE_RELEASE`, `_DATASET_MISSING` and
  `_INVALID_MANIFEST`. A monitor and `self-evolve` schedules can start cycles.
  Cycles persist in `self_evolve_cycles` (migration 074);
  `PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD` caps each one (default 1).
- Persistent cost ledger (migration 073) behind per-invocation, organization
  daily and capability daily caps, enforced before every model call. Pricing
  has a single table in `llm/pricing.ts` (`claude-haiku-5-5` and the simulator).
- Typed `ProviderError` with bounded retries; durable jobs honour the
  provider's retry verdict and `retry-after`.
- Live evaluation harness (`pnpm eval:live`) with 46 cases, a spend ledger,
  Wilson intervals, recorded replay fixtures that run in `pnpm test`, and LLM
  judge calibration tooling.
- `pnpm knip` for unused files, exports and dependencies; CI jobs for coverage,
  a built-server smoke test and manual live evals.
- Operations pages for cost control, provider errors, the release gate,
  self-evolve and runbooks.

### Changed
- **Breaking for API callers:** `GET /api/datasets?capabilityId=` and
  `GET /api/datasets/:id/cases` return one page, `{ items, total }`, instead
  of every row as a plain array. They take `page` (from 1) and `pageSize`
  (at most 100, the default). To read everything, request pages until
  `page × pageSize ≥ total`. The SDK and CLI never called these routes; the
  web app reads the first page and says when more exist.
- **Breaking for API callers:** `POST /api/intents/:id/outcomes` answers
  409 `OUTCOME_BUSY` while another outcome of the same intent is queued or
  running. It now runs as a server-side job: send `Prefer: respond-async` to
  get 202 with the job at once, then read it at
  `GET /api/intents/:id/outcomes/:jobId` or cancel it at
  `POST /api/intents/:id/outcomes/:jobId/cancel`. Without the header the
  call still waits for the result.
- Eval runs and eval-suite runs have two more end states, `cancelled` and
  `interrupted` (its server stopped). Callers that switch on the status must
  handle them; neither counts as a pass or a failure of the release gate.
  `POST /api/eval/run` answers 409 `EVAL_RUN_STARTED` for a run that was
  already started, and the start routes answer 202 at once with
  `Prefer: respond-async`.
- **Breaking for CLI scripts:** `promptsheon eval gate <repoId> <trials.json>`
  now gates on the trials in the file and exits with the new code 9
  (`GATE_FAILED`) when the gate fails; it used to post a sample trial and
  exit 0.
- **Breaking for API callers:** an eval-suite run needs at least one trial;
  it no longer grades an invented one. A suite passes only when its mean
  clears the threshold and no trial was vetoed by a hard grader or left
  unscored.
- Agent specifications are refused at `validate` and `create` with
  `MODEL_UNPRICED` when no run could price their model, and with
  `GUARDRAIL_UNENFORCEABLE` when an input, output, content or policy
  guardrail has no checkable config.
- The gateway no longer falls back to another provider after a client error,
  refusal or unexpected tool call.
- Trace auto-eval uses the shared LLM judge and its reply contract.
- The default model is `claude-haiku-5-5`; models without a verified price are
  refused unless `llm.allowUnpricedModels` is set, for streaming too.
- Server tests are type-checked as part of `pnpm typecheck`, and CI runs every
  browser spec.
- `.env.example` targets Anthropic `claude-haiku-5-5` and lists the spend caps
  and self-evolve settings.
- Release promotion and canary rollback judge a release by its newest
  completed evaluation run (passed, score at least 0.7); an older pass can no
  longer outvote a later failure.
- The planner validates structured output and returns a flagged single-node
  plan (`degraded: true`, `degradedReason`) instead of an unchecked one.
- `/v1/chat/completions` reports `length` and `content_filter` as
  `finish_reason` for truncated and refused answers.
- Experiment summaries use Fisher exact tests, Wilson and Newcombe intervals
  and a Bonferroni correction, and name no winner while an arm is
  under-sampled.
- Failed schedule fires advance to the next cron slot. Only the `self-evolve`
  schedule kind has a handler; other kinds are disabled on first fire.
- Evolution holds out cases, meters every call and charges the caller's
  organization.
- Executor: tool results are screened for prompt injection, leaking tool
  arguments are refused, and spend is accounted on every path.

### Fixed
- The goal evolver's run meter priced a reviser call from its plain input
  and output tokens only, leaving out prompt-cache reads and writes, so a run
  that used the cache was under-counted against its budget.
- A Strands agent call that Claude refused, or that a content filter or
  guardrail stopped, ended with a normal-looking result, so the planner,
  compiler, judges, goal-evolver reviser, knowledge curator and executor tool
  nodes could use the partial text as an answer. Every agent call now goes
  through one contract that rejects a refused or cut-off answer with an error
  naming what the call was for; the judges, reviser and curator previously had
  no handling for an answer cut off at the token limit either. A test fails
  when code invokes a Strands agent any other way.
- The executor's per-provider circuit breaker counted a refusal, a cut-off
  answer or a rejected request as a provider failure, so five of them opened
  the circuit and blocked every node using that provider for 30 seconds.
  Only failures that say the provider is unhealthy count now.
- A node with tools ran on a Strands agent that already carried the node's
  system prompt, and its user message repeated that system prompt, so every
  model call paid for it twice and the model read the instructions twice. The
  agent's user message now holds only the filled user template and the
  upstream inputs. Nodes without tools still send one combined prompt, once.
- A manifest run stopped at its first failed node, abandoning branches that did
  not depend on it, and ran nodes in waves, so a fast chain waited for an
  unrelated slow node. Nodes now start as soon as everything they depend on
  completed and a concurrency slot is free. A failed node skips only the nodes
  downstream of it: they are recorded with status `skipped` and the upstream
  node that blocked them, and the stream emits `node_skipped`. Independent
  branches run to the end. The run still ends `failed` when any node failed;
  completed nodes are kept, so a retry re-runs only what did not complete.
- A tool call was journaled only after the tool returned, so a crash between
  a tool's side effect and that write left no trace and a resumed run repeated
  the call unknowingly. The executor now journals each call's intent, with its
  idempotency key, before invoking the tool (migration 089 adds the `started`
  checkpoint state), and does not run a tool whose intent cannot be recorded.
  A resumed run re-sends an unfinished call with the same key, so a tool with
  side effects can deduplicate it, and evidence marks the call
  `resumedUnfinished`. A tool result that cannot be journaled is now logged
  instead of silently ignored.
- Shutting down closed the database under running evolutions: self-evolve
  cycles were never awaited, and goal-evolution jobs ignored the worker's stop
  signal, so their outcome and spend were lost. An evolution can now be stopped
  through its signal: the execution in progress is aborted, no further
  iteration starts, and finished iterations stay saved. On shutdown the server
  stops self-evolve cycles and the job worker and waits for both before closing
  the database; an interrupted cycle is recorded as failed with its spend.
- A run's live events (node started, completed or failed, and the run
  completing) reached only subscribers in the server process that ran it. Since
  runs became durable jobs, any server can claim one, so a streaming
  `POST /api/executions` could miss every event. Each run's events are now
  stored in order (migration 088) and streams read them from the database, so
  they arrive whichever process runs the job. Each event arrives once and in
  order, with its sequence as the SSE id. Events are pruned after seven days.
- Goal evolution (`POST /api/manifests/:hash/evolve`) ran inside the HTTP
  request, so a request that timed out lost its result. It is now a durable
  job (migration 087) that outlives the request. The route still answers with
  the result when the evolution ends. A unique index on the job table admits
  one unfinished evolution of a manifest per organization across every
  server process; a second request gets 409 `EVOLUTION_IN_PROGRESS` without
  running. An evolution runs once: if a crash interrupts it, the job fails
  and keeps the progress it saved, instead of spending its budget again from
  the start.
- Goal evolution saved its state only when a run ended, so a crash mid-run
  lost every finished iteration's history and score, and the spend they cost.
  The state is now saved after every iteration, so a crash keeps the finished
  iterations and their spend.
- A manifest run (`POST /api/executions`) ran its whole DAG inside the HTTP
  request, so a crash or deploy lost every completed node's output and spend
  and left no record. Each run is now a durable job (migration 086): its
  nodes checkpoint as they complete, and if the process dies another worker
  resumes the run and re-runs only the unfinished nodes. A run that fails on
  a transient provider error retries the same way. The response is unchanged.
  A client that disconnects still cancels its run, and the cancelled job is
  kept. A full queue answers 429 `QUEUE_CAPACITY_EXCEEDED`. The execution
  record is written once, by the attempt that ends the run.
- When a later planner stage returned unusable output, `POST /api/ideas/plan`
  dropped every earlier stage and answered with the raw idea as a one-node
  plan. The degraded plan now keeps what validated: Claude's extracted goal and
  acceptance criteria once that stage passed, and the full DAG once the DAG
  stage passed. Only what is missing falls back.
- A manifest's `runtime.nodeTimeoutMs` was never enforced, so one node could
  use the run's whole time budget. A node that outlives it now fails with
  "node timed out" and its model and tool calls are aborted, while the rest
  of the run goes on. The default rises from 10 to 120 seconds, enough for a
  Claude tool loop. **Upgrade note:** stored manifests keep the value they
  were saved with, so a node saved with the old 10-second default is now
  held to it; raise `nodeTimeoutMs` on manifests whose nodes run longer.
- Manifest fields the runtime accepted and then ignored now take effect or
  are refused. A node's `dependsOn` orders it after the named nodes (and is
  checked for missing nodes and cycles like an edge); a `summarizing`
  conversation manager summarizes old messages with the node's model instead
  of keeping the whole history; and a manifest or node asking for `session`
  or `persistent` memory or state, which the runtime does not provide, fails
  validation instead of silently running stateless.
- "One goal evolution per manifest" held only inside one server process,
  so two replicas sharing a database could evolve the same manifest at once
  and race on its evolution state and proposals. Runs now also take a
  database lease (migration 084), renewed while the run lives and expiring a
  minute after its process dies.
- Conversation sessions (`/api/sessions`) were JSON files under the CAS
  path, rewritten in place on every change, so a crash mid-write corrupted
  a session and the next start skipped it silently. They also sat outside
  database backups, and a session or append had no size limit. Sessions now
  live in the database (migration 083), appends are transactional, and a
  session is capped at 1,000 messages (100 per append, 32,000 characters
  per text block); a full session answers 409 `SESSION_FULL`. Existing
  session files are moved into the database at startup and renamed
  `*.imported`; a file that cannot be moved is left in place and logged.
- A resumed execution replayed a tool result journaled by its earlier
  attempt without authorizing the call again, so a tool whose permission had
  been revoked in between kept feeding its output to the model. A replayed
  call is now authorized like a live one.
- A server that started marked failed every self-evolve cycle then running,
  including cycles that another live replica sharing the database was still
  running. A running cycle now beats a heartbeat every 15 seconds, and only a
  cycle that has missed four beats is failed; the check also repeats while
  the server runs, so a crashed replica's cycle no longer blocks its
  capability until the next restart (migration 082).
- Cancelling a durable execution that a worker in another process was
  running took effect only at that worker's next lease renewal, up to about
  100 seconds later, and the agent kept calling tools meanwhile. A running
  attempt now checks every second that it still holds its job and stops as
  soon as it is cancelled or taken over.
- Capping a long tool output or error message could cut an emoji or other
  astral character in half, leaving a lone surrogate that strict JSON and
  UTF-8 encoders, model APIs among them, reject. Truncation now keeps
  surrogate pairs whole.
- Promoting an approved mutation proposal over a release that became active
  in the target environment after the proposal was made silently reverted
  that release's changes. Such a promotion is now refused unless the newer
  release is the proposal's own base. Unexpected promotion and validation
  errors are answered with a generic 500 instead of their internal message.
- An upstream node's output reached the downstream node's prompt without
  that node's pre-guardrails or the red-team scan, which covered only the
  run's inputs, so a prompt injection or blocked value produced by one node
  crossed the edge into the next. Upstream outputs are now scanned and
  redacted like inputs.
- A durable execution worker whose lease had expired could still complete,
  fail or requeue the job, and overwrite its checkpoints, after another
  worker had claimed it, so the live attempt was aborted or resumed from
  stale output. Every write of an attempt is now fenced by its worker and
  attempt number; a superseded attempt's writes are refused and it stops at
  its next checkpoint.

- The server started without a spend gate, so the playground, the planner,
  prompt compilation and knowledge curation refused every model call. One
  gate now admits and bills every model call path, and scheduled release
  evaluations bill each judge call to the release's organization.
- A provider key saved during onboarding or in settings reached model calls
  only after a restart; it now applies to the next call.
- Cancelling an execution, or running out its time budget, did not stop an
  in-flight Anthropic request, so the run waited for Claude to finish
  answering. The request is now aborted.
- Execution node agents printed their output to the server's stdout.
- The planner accepted sub-idea ids longer than a DAG node id may be, so such
  a plan could never be built and always degraded after three model calls.
  The limit is now enforced, and repaired, at the decomposition stage.
- Manifests were identified by content hash across every organization.
  Saving content another capability already had moved the stored manifest,
  and its maker-checker votes, to the new capability; a draft saved without
  a capability, and `GET /api/manifests/:hash`, were readable by every
  organization; `POST /api/manifests` accepted another organization's
  capability; and goal-evolution history was shared by identical manifests.
  A manifest is now identified by organization and hash (migration 079):
  each organization keeps its own copy, votes and evolution state, and every
  manifest read, vote and run is scoped to the caller's organization.
- A manifest registered from raw JSON (capability versions, releases and
  promoted proposals) read back with no nodes unless the same content had
  also been saved through `POST /api/manifests`. Manifests are now read from
  their stored JSON.
- Injected node failures never fired, because the executor looked them up
  without the run's organization.
- Budget and per-user quota routes let a request with no organization read
  and change any organization's records. They now refuse it.
- A durable run's `resourceBudget.maxCostUsd` was checked only after the run
  finished, so a run could spend past it before failing. It is now enforced
  before every model call, tool-loop follow-ups included.
- The eval gate failed open for a suite whose current version could not be
  found: the suite was dropped from the result. It is now reported as a
  regression with score 0, so the gate fails.
- A durable job resumed after a crash repeated tool calls it had already made:
  the journal and idempotency key now identify a call by tool, input and
  order, not by the provider's tool-use id.
- Spend on a refused, truncated or cancelled answer that the provider billed
  was lost; it now reaches the trace and the cost ledger.
- Eval-suite regex graders accepted patterns that backtrack catastrophically.
- OpenAI-format cached prompt tokens were priced at the full input rate.
- Goal evolution read an aggregate with an errored scorer as a real score.
- CLI dry runs printed the API key.
- Signing-key management was open to non-admins.
- Cost caps and a turn limit now bind across executor tool loops.
- Knowledge imports kept reviews whose reviewed content had changed.
- Stored timestamps are ISO-8601 UTC.
- `GET /api/analytics/cost` and the budget forecast returned every tenant's
  spend; they are now scoped to the requesting organization.

### Removed
- `POST /api/commits/_sign-helper` and `GET /api/releases/:id/notes`, which no
  client called. The SDK's `signCommit` builds the signed message itself.
- `packages/shared/db/migrations/000_down.sql`, which nothing read and which
  dropped only part of the schema, and the stale hand-kept migration list
  `packages/shared/db/schema.ts`. Migrations only go forward; roll back by
  restoring the pre-upgrade database copy.
- The in-memory webhook receiver with its built-in example endpoint, the
  unused `webhook_endpoints` table, and `PROMPTSHEON_WEBHOOK_SECRET`. The
  receiver ran nothing (its route named no organization), lost its replay
  state on restart, and replaced the JSON parser of every route; incoming
  webhooks replace it.
- The `simulated` LLM provider and its canned-output model. Every model call
  now reaches a real provider. A stored or configured `simulated` provider is
  read as unconfigured (migration 080 clears it, and maps mutation proposals
  authored by `simulator` to `system`); `PUT /api/settings` rejects it.
  Onboarding asks for a provider key. Tests replay recorded Claude exchanges
  through a local Claude API endpoint instead.
- Unreferenced barrels, modules and exports across the server, shared and CLI
  packages, and the CLI's unused dependency on `@promptsheon/shared`.

- Renew durable execution leases during active attempts and enforce an
  explicit maximum execution duration, preventing duplicate ownership while
  preserving bounded timeout behavior.

- Scope gateway cache entries by tenant and actor so identical prompts cannot
  reuse another user's response.

- Add an authenticated OpenAI-compatible `/v1/chat/completions` gateway route
  for SDK/framework integrations, including validated chat messages and a
  buffered SSE compatibility response for `stream: true` requests.

- Register credential-free `json.parse` and `text.length` tool adapters behind
  the existing organization, execution, and manifest allowlist checks.

- Add a browser-safe shared tool catalog and DAG editor controls for attaching
  built-in tools to a node while keeping its execution allowlist synchronized.

- Fix DAG editor template hydration and canvas sizing so loaded nodes remain in
  state and render visibly after a template is applied.

### Removed
- Removed the experimental VS Code extension workspace. Promptsheon now
  focuses on the self-hosted API, Next.js console, CLI, SDK, and public
  developer documentation; the extension was not part of the supported
  product surface.

### Changed
- Aligned the repository runtime baseline on Node.js 26.8.1 through `.nvmrc`,
  package engine constraints, CI, Docker, and contributor documentation.
- Rewrote the root README around the current product model, quickstart,
  integration surfaces, architecture, operations, and supported commands.
- Updated the public API/SDK guide with executable SDK and CLI workflows.
- Moved release-service construction into the application composition root and
  removed the unused repository-route escape hatch.

### Added
- **Agent specification vertical slice** — the console, SDK, and CLI now support
  workspace-scoped immutable revisions, lineage, diffs, publishing, durable
  simulator execution, cancellation, evidence inspection, child revisions, and
  advanced policy overrides without a provider credential. Parent hashes are
  validated within the workspace boundary, and CLI listing supports pagination
  and lifecycle filters.
- **Docker packaging** — multi-stage `Dockerfile` that compiles
  the shared + server + frontend workspaces into a single
  non-root container. The runtime image is based on
  `node:26-alpine`, exposes `:8080`, ships a healthcheck
  against `/api/health`, and stores the SQLite + CAS on a
  `/data` volume. The CI workflow's docker job now builds
  the image on every push to master and runs a smoke check
  (`node --check` + a live `/api/health` curl). README
  Installation > Option 3 documents the `docker build` /
  `docker run` flow.

- **Cedar authorization (IN-0)** — `packages/server/src/policy/`
  ships the single source of truth for every authorization
  decision in the platform: `authorizer.ts` (loads + caches the
  policy + schema), `principal.ts` (extracts the principal from
  request headers, including a `Role` path for tests + replay
  tooling), `gate.ts` (Fastify preHandler that calls the
  authorizer), `regression.ts` + `eval-cli.ts` (the
  `pnpm policy:eval` script that fails CI on any drift in
  `policies/promptsheon.cedar`). The boot sequence
  (`src/index.ts`) installs the singleton authorizer at boot.
  9 authorizer + 15 principal + 2 regression + 4 gate = 30 new
  vitest cases. `pnpm policy:eval` exits 0 with 14/14 cases
  passing.

- **Identity & SPIFFE Verifiable Identity Documents (AG-4)** —
  `packages/server/src/identity/` ships the Agent-identity
  primitives. `apikey.ts` mints and verifies opaque API keys,
  `svid.ts` signs and verifies ed25519 SVIDs, and `verify.ts`
  unifies the two into a single verifier. The auth middleware
  (`packages/server/src/middleware/auth.ts`) now accepts
  `Authorization: SVID <token>` and stamps the request with a
  Cedar `Agent` principal (id + org + classification). The
  SVID public key is loaded from `PROMPTSHEON_SVID_PUBLIC_KEY_PEM`;
  per-org signing keys wire in through `SigningKeyRepo` once
  the per-org key rotation lands. Migration 051 introduces the
  identity tables.

### Changed
- `packages/server/src/policy/authorizer.ts` resolves the
  default policy path via `import.meta.url` so the boot
  sequence works from any cwd (was `resolve('packages/server/...')`
  which silently broke when launched from a different
  directory).

## [v0.4.2] - 2026-08-25

The end-of-audit release. Closes every issue surfaced by the
production audit (initial pass + R1–R6 follow-up). Maker-checker
flow now actually works end-to-end: bootstrap → workspace →
project → capability → version → release → approval → activation
gate, fully verified by curl + the Playwright tier suite.

### Added
- **`/api/webhooks` CRUD** — org-scoped store with
  `label, url, events, active`; GET/POST/PUT/DELETE handlers
  and audit entries on every mutation.
- **`/api/feature-flags` CRUD** — backed by an extended
  `FeatureFlagRepo`; migration 042 adds a JSON `value` column
  so flags can carry richer payloads than a boolean toggle.
- **`GET /api/capability-versions/:versionId/manifest`** — the
  drilldown for `/app/manifests/[versionId]`; returns the
  parsed manifest object plus metadata, size, and capability
  linkage.
- **`PUT /api/preconditions/:id`** — toggle `enabled` and
  other fields. Migration 043 adds `updated_at`.
- **`/api/capabilities/:id/self-evolve` (state) and
  `/api/capabilities/:id/self-evolve/run` (cycle)** —
  capability-scoped shortcuts that mirror the legacy paths.
- **`POST /api/invoke` alias** — accepts `{capabilityVersionId,
  inputs, …}`, resolves the version's `manifestHash` and
  forwards to the canonical execute path.
- **`GET /api/goals/:hash` drilldown** — returns real
  iteration history + snapshots persisted on
  `GoalEvolutionState`. Frontend `/app/goals/[hash]` renders
  Overview / Iteration history / Snapshots tabs.
- **`/app/manifests/[versionId]`** — real 3-tab page
  (Overview, Approvals, History) instead of the
  "Manifest not found" empty state.
- **`/app/repos` "New repository" dialog** — typed Zod form.
- **`/app/releases` "New release" dialog** — react-hook-form
  + Zod.
- **`requireAdmin()` middleware** — applied to 14 management
  routes.
- **`new-repository-dialog.tsx` and `new-release-dialog.tsx`**
  — typed `react-hook-form + zodResolver` form primitives.
- **`DataTable<T>`** — generic with `Column<T>[]`,
  `<caption>`, `scope="col"`, sortable headers,
  focus-visible ring.
- **`unwrapList<T>` / `unwrapFirst<T>` helpers** in
  `lib/api.ts` — normalize the three backend list response
  shapes (`Array` / `{items,total}` / `{<plural>}`).
- **Migrations 042 / 043 / 044** — feature-flag value column,
  preconditions updated_at, manifest_dag drafts column.
- **Frontend lint config** — `frontend/.eslintrc.json`
  extending `next/core-web-vitals`, with `as unknown as <T>`
  banned via `no-restricted-syntax`.

### Changed
- **`AGENTS.md`** — corrected stack claim from
  "React 19 + Vite + React Router v7" to "Next.js 16 App
  Router + TanStack Query + axios + shadcn/ui".
- **`/api/workspaces` and friends** — pagination now
  coerces `?page=1` (string) to a number at the schema
  level, so the frontend's request shape passes without 422.
- **`.env.example`** — documents `PROMPTSHEON_WEBHOOK_SECRET`
  and the `PROMPTSHEON_ALLOW_SYSTEM_ACTOR` toggle.
- **`workspaceApi.list/get/create/update`** — return the
  same `{data: T}` shape the rest of the codebase expects
  from axios callers.

### Fixed
- **Maker-checker gate no longer silently passes** —
  `BaseRepo.findById` camelizes snake_case columns before
  returning, so the gate correctly reads
  `release.createdBy`. Self-approval is blocked again.
- **DAG editor Save** — `mergeDraftManifest()` synthesises
  safe defaults for every required `Manifest` field when the
  editor saves a partial draft.
- **Release-route `require('node:crypto')`** — replaced with
  a static ESM `import { createHash } from 'node:crypto'`.
- **Manifest-hash canonicalization** — both version-create
  and release-create use raw-string SHA-256.
- **Org-context-middleware key mismatch** —
  `routes/webhooks-crud.ts` now reads `organizationId` (the
  key the middleware sets), not `orgId`.
- **System-actor bypass disabled in production** — the
  always-on `X-User-Id: api` → admin context fallback is
  scoped to non-production via
  `PROMPTSHEON_ALLOW_SYSTEM_ACTOR`.
- **Webhook secret no default in production** — `index.ts`
  throws on missing `PROMPTSHEON_WEBHOOK_SECRET` when
  `PROMPTSHEON_NODE_ENV=production`.
- **LLM-key echo to `process.env` removed** — `bootstrap.ts`
  no longer mirrors user-supplied LLM keys via `mirrorEnv()`.
- **Admin gate on 14 management routes** — `/api/users`,
  `/api/api-keys`, `/api/settings/:key`, `/api/webhooks`,
  `/api/feature-flags`. Non-admin callers get 403.
- **Role escalation cap on api-keys POST** — even an admin
  cannot mint a key with a role higher than their own;
  non-admins are silently demoted to `reader`.
- **`/api/audit/verify` and `/api/audit/state` whitelisted
  as public** — the docs link opens in a new tab and the
  browser cannot attach session headers.
- **Frontend `subscribeSSE` cancel** — captures the active
  source in a closure and clears the reconnect timer.
- **`/app/goals`** — was using raw `fetch('/api/goals')`,
  bypassing the axios interceptor. Switched to
  `client.get('/goals')`.
- **`/docs` search** — pruned 4 dead links; added `/docs` to
  the index.
- **`docs/sdk` page** — no longer reads
  `process.env.PROMPTSHEON_API_KEY!`. Replaced with a
  literal placeholder.
- **Frontend `data-table` snake/camel** — `/app/projects` and
  several other pages no longer needed `as unknown as X`
  casts.
- **Empty `manifest_dag` registrations on editor Save** — the
  manifest now gets upserted with the correct hash on every
  version/release save.

### Security
- **12 new admin-gated routes** — see above.
- **Snake-case → camelCase mapper in `BaseRepo.findById`** —
  fixes a class of latent bugs where `update()` methods bound
  undefined into NOT NULL columns.
- **Audit chain verify + state publicly callable** —
  `PUBLIC_PATHS` in `auth.ts` includes both endpoints.

### Tests
- **Server: 322 → 619 vitest cases, 0 fail.** New spec files
  cover webhooks, feature-flags, audit-verify public,
  approval reconcile, self-evolve reconcile, compiler prompt
  legacy body, preconditions update, version manifest,
  admin gating, repo routes, identity, SVID, authorizer,
  principal extraction, policy regression, gateway,
  scheduler, retention, firewall.
- **Shared: 4 files / 36 vitest cases, 0 fail.**
- **Frontend Playwright tier suite rewritten** against the
  new contracts — 10 spec files covering 41 routes,
  forms, manifest detail, approvals, admin gating.

## [v0.4.1] - 2026-08-23

Hotfix release between v0.4.0 and v0.4.2. Re-shipped the audit
gate that had been removed in v0.4.0, fixed two migration
runner bugs that fired on the new deployments, and added
`requireAdmin()` (the in-tree seed of the v0.4.2 admin gate).

### Fixed
- Audit gate re-introduced on `/api/audit/state` so
  unauthenticated reads of the chain state return 401.
- Migration runner no longer crashes on an empty
  `migrations` table; it now seeds with `version = 0`.
- `BaseRepo.findById` returns `null` instead of throwing on
  a missing row, matching the typed `T | null` contract.

## [v0.4.0] - 2026-08-20

### Added
- **Repositories** — a workspace-scoped Git-native store:
  branches, tags, content-addressed commits, merge requests,
  file content tree. Auto-creates the default branch on repo
  creation.
- **Operator signing keys** — per-org ed25519 public-key
  registry. The platform records a detached signature on
  commits; verification re-derives the canonical payload.
- **6-state release machine** —
  `draft → review → approved → canary → active → rolled_back`
  with env overlays, rule-based canary routing, and a
  transition log.
- **Merge requests with maker-checker** — author ≠ approver
  enforced; inline comments; approvals/decisions surfaced to
  the audit chain.
- **Vault + KMS** — AES-256-GCM at rest with a swappable
  KMS. The `Kms` interface lets production deployments swap
  in `AwsSecretsManagerKms`, `HashiCorpVaultKms`, or
  `DopplerKms` without touching the read path.
- **Org settings** — per-org residency
  (`local | us | eu | ap | sa | me | af`),
  `encryption_at_rest` toggle, `kms_provider` selection.
- **Eval harness** — versioned suites, four deterministic
  graders (regex, schema, tool-call, transcript), `passAtK`
  and `pass^k`, calibration via Cohen's κ and Krippendorff's
  α, human-review queue.
- **Eval gate** — `POST /api/repos/:id/eval-gate` is
  callable from any external CI; returns
  `{ ok, score, regressions, suites }`.
- **Red-team packs** — seeded corpora for prompt-injection,
  jailbreak, and data-exfiltration with resistance scoring
  and run history.
- **Experiment tracking** — A/B-style variants per release
  with side-by-side compare; assignments record per-case
  outcomes.
- **Incident-driven eval case proposals** — operators or
  background subscribers can flag a failed transcript;
  reviewers accept or reject; accepted cases commit into
  the suite.
- **Pareto-frontier meta learner** — across experiment
  variants; `pickCheapestFrontier(threshold)` selects the
  cheapest frontier point above a target pass-rate.
- **Retention cron** — `RetentionSweeper` runs on server
  start and every 6 h; prunes `eval_results` +
  `human_review_queue` past the configured horizon; the
  audit chain is never swept.
- **OpenAPI 3.1 emitter** — `/api/openapi.json` documents 27
  operations across repos, contents, commits, MRs, signing,
  eval suites, and org settings.
- **Public docs site** at `/docs/*` — quickstart, repos,
  releases, evals, vault, signing, retention, CLI, SDK.
  Brand-matched dark theme.
- **CLI (`@promptsheon/cli`)** — `login`, `repos list`,
  `eval gate <repoId>`, `release approve <id>`. Auth via
  `PROMPTSHEON_API_KEY` bearer.
- **SDK (`@promptsheon/sdk`)** — typed fetch wrapper:
  `PromptsheonClient` for repos, branches, contents,
  commits, MRs, signing keys, sign/verify, eval suites,
  gate.
- **Front-end surfaces** for the new backend: `/app/repos`,
  `/app/eval/suites`, `/app/vault`, `/app/search`,
  `/app/admin/cost`, `/app/api-keys`, file-content viewer
  in the repo tree.
- **Brand primitives** — `BarChart`, refined `Drawer`, and
  per-surface empty states with the same dark/cool-accent
  system.

### Changed
- **Routes (sidebar)** — added Repositories, Merge
  requests, Search, Suites, Vault, Cost & analytics, Signing
  keys; kept legacy Workspaces, Releases, Audit, etc.
- **Auth middleware** — Bearer tokens are now the canonical
  path; `X-User-Id`/`X-Org-Id` remains as the dev-tools
  fallback.
- **Releases** — `create()` now writes `draft` (was
  `pending`); `rollbackAtomically()` transitions to
  `rolled_back` (was `superseded`).

### Fixed
- `MembershipRepo.findOrgMembers()` now maps snake_case
  columns to camelCase, so cross-org requests no longer
  return 403 NOT_ORG_MEMBER.
- Migration 031 derives `repo_id` from `c.project_id` and
  uses `c.project_id` (not `c.repo_id` which does not exist
  on `capabilities`).
- `CostRollupRepo.rollupsForOrg()` joins through `projects`
  to `workspaces.org_id`; ingestion + read round-trip
  verified.
- `fingerprintSpki` returns the full 64-char hex to match
  what `openssl`/`ssh-keygen` report.
- `audit_log` writes no longer blow up with a missing
  `system` user; tests that drive the helper path seed it.

### Security
- Vault rotation mints a fresh key and re-encrypts every
  secret under it; old keys remain readable for historical
  verification.
- Org-level `encryption_at_rest` toggle + `kms_provider`
  allow per-tenant policies without code changes.

## [v0.3.x] - 2026-07

The 0.3.x line shipped the Fastify + Strands backend,
the Next.js frontend shell, the DAG editor prototype, and
the first-pass releases / canary / maker-checker loop.
Detailed release notes predate the adoption of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
refer to the [closed-issue map](docs/MARKET-GAPS.md) and
git tag history for per-change attribution.

## [v0.2.0] - 2026-05

Initial self-hosted prompt-management platform. SQLite
storage, content-addressed store, basic audit chain,
single-org admin. Pre-Changelog.

## [v0.1.0] - 2026-03

First cut of the platform. Bootstrapping scripts,
filesystem-backed CAS, REST surface. Pre-Changelog.

---

The format of this file follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/).
Sections in each release use the canonical
`Added` / `Changed` / `Deprecated` / `Removed` / `Fixed`
/ `Security` ordering. Versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).
