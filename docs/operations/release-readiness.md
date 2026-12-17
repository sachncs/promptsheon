# Release readiness record

Every claim below names the evidence it rests on: a CI run, a committed result
file, a test or a command anyone can rerun. Anything not backed that way is
listed as open, not claimed. This is not a certification and not a
production-capacity claim for any particular deployment.

## State on 2026-12-17: not fully green

CI run `50024492618` on commit `9e2a7b84` passed every job except the three Browser Tests jobs. Each of those failed the same two journeys and passed the other 282. Feature briefs 1 to 9 are built since the 2026-12-16 record.

| Gate | Result | Evidence |
| --- | --- | --- |
| Type checks, lint, dead-code check, doc links, inventory drift | Pass | CI `50024492618`, TypeScript Type-Check job |
| Requirements ledger | Pass: 66 requirements, all 66 fully evidenced, 0 known gaps; 374/374 endpoints and 83/83 pages evidenced | [ledger](../requirements/ledger.md), `pnpm ledger:check` |
| Server and shared tests, recorded Claude replays included | Pass: 4,982 server tests in 357 files, plus 263 shared, 63 CLI and 38 SDK tests | CI `50024492618`, Server Tests job |
| Mutation testing (cost and safety core; access control) | Pass: 91.31% and 96.97% (gate 85%) | CI `50024492618`, both Mutation Testing jobs |
| Browser journeys with WCAG 2.2 AA scans (axe) | **Fail**: 282 passed and 2 failed on each of Chromium, Firefox and WebKit | CI `50024492618`, three Browser Tests jobs |
| Visual comparison of key screens | Pass: 22 | CI `50024492618`, Visual Baselines job |
| Build, built-server smoke, reliability baselines (prompt security benchmark 53/53) | Pass | CI `50024492618` |

The two failing journeys need their Claude exchanges recorded again; replay refuses a request it has no recording for.

- **Tier 11** (a Claude preview from the editor): Run preview now sends the input the person types, not a fixed sentence (`fae19075`).
- **Tier 20** (an intent-built agent's outcome runs): a built agent now passes its declared settings to every run (feature brief 1, `0808f107`).

Walk task 2 needs a new recording for the same reason as tier 20. Recording needs a working Anthropic key, and the local key is refused (401). Until these are recorded again, the 2026-12-16 record below is the last fully green state.

Playwright moved to 1.66 (Firefox 162). The Firefox build shipped with 1.65 crashed its content process (signal 11) during axe scans of the editor's preview input and the blocked merge request page.

## Verified on 2026-12-16

CI run `49856573079` on commit `9908c5cb` passed every job. Since 2026-12-13, endpoints with no evidence were deleted or tested, and the UX task walks were re-run after their findings were fixed.

| Gate | Result | Evidence |
| --- | --- | --- |
| Type checks, lint, dead-code check, doc links, inventory drift | Pass | CI `49856573079`, TypeScript Type-Check job |
| Requirements ledger | Pass: 66 requirements, all 66 fully evidenced, 0 known gaps; 362/362 endpoints and 83/83 pages evidenced | [ledger](../requirements/ledger.md), `pnpm ledger:check` |
| Server and shared tests, recorded Claude replays included | Pass: 4,816 server tests in 347 files, plus 240 shared, 63 CLI and 37 SDK tests | CI `49856573079`, Server Tests job |
| Mutation testing (cost and safety core; access control) | Pass: 91.31% and 97.64% (gate 85%) | CI `49856573079`, both Mutation Testing jobs |
| Browser journeys with WCAG 2.2 AA scans (axe) | Pass: 265 on each of Chromium, Firefox and WebKit | CI `49856573079`, three Browser Tests jobs |
| Visual comparison of key screens | Pass: 22 | CI `49856573079`, Visual Baselines job |
| Build, built-server smoke, container build, reliability baselines (prompt security benchmark 53/53) | Pass | CI `49856573079` |
| CLI and SDK requests match the server's routes and access rules | Pass | `packages/server/test/security/client-routes.test.ts` |
| UX task walks: eight first-time tasks through the console only | All 8 complete (2 cleanly, 6 with friction); open findings and the feature-sized follow-ups are listed | [task walks](../ux/task-walks-2026-12-14.md), [feature briefs](../roadmap/feature-briefs-2026-12-16.md) |

A built agent's run is now recorded and replayed in CI (tier 20 and walk task 2): Haiku only, through the repository's spend ledger ($1.59 of its $3 cap spent in total). The walk surfaced one product gap that the recording had hidden: an intent-built agent cannot be given the settings its intent declares (feature brief 1).

## Verified on 2026-12-13

CI run `49114898522` on commit `c8eb7ca1` passed every job:

| Gate | Result | Evidence |
| --- | --- | --- |
| Type check of every package (server, its tests and eval harness, frontend), frontend lint, dead-code check (knip), doc links, inventory drift | Pass | CI `49114898522`, TypeScript Type-Check job |
| Requirements ledger: every route, page and module maps to a requirement, and every requirement with no known gap has a test that exercises it | Pass: 66 requirements, 42 fully evidenced, 317/362 endpoints and 66/83 pages evidenced, 62 known gaps listed by name | [ledger](../requirements/ledger.md), `pnpm ledger:check` |
| Server and shared tests, recorded Claude replays included | Pass: 4,439 server tests in 318 files, plus 197 shared, 60 CLI and 37 SDK tests | CI `49114898522`, Server Tests job |
| Mutation testing of cost caps, spend guard, outbound URL policy, suite gate, record completeness, alert evaluator and tool authorizer | Pass: 91.31% (gate 85%) | CI `49114898522`, Mutation Testing (mutation) job |
| Mutation testing of the access-control middleware (access gate, effective role, agent scope, admin guard, organization context) | Pass: 96.63% (gate 85%) | CI `49114898522`, Mutation Testing (mutation:access) job |
| Production build and smoke test of the built server | Pass | CI `49114898522`, Build and Built Server Smoke jobs |
| Browser journeys, each with WCAG 2.2 AA scans (axe), with the console's security headers on (the development server's policy, which also allows `eval`) | Pass: 246 on each of Chromium, Firefox and WebKit | CI `49114898522`, three Browser Tests jobs |
| Visual comparison of 7 key screens per browser against Linux baselines | Pass | CI `49114898522`, Visual Baselines job |
| Container build and readiness check, with a vault master key | Pass | CI `49114898522`, Docker Build job |
| Credential-free reliability baselines | Pass | CI `49114898522` |
| No model credential in CI | Holds | Every model call in CI replays an exchange recorded from the real Claude API; a request with no recording fails. Live evals run only when dispatched by hand ([testing policy](../TESTING-POLICY.md)) |

## Security review (internal)

Recorded chapter by chapter in the [ASVS 5.0 Level 2 self-assessment](../security/asvs-l2.md).
Three internal review rounds read the server for access-control, tenant-isolation,
injection and data-exposure faults; every finding was fixed with a test that fails
without the fix, except the open items below. Methods: a route-by-role access matrix
over every registered route (`test/security/access-matrix.test.ts`), a tenant-schema
check over every table and SQL statement (`test/security/tenant-schema.test.ts`), the
mutation runs above, an authenticated OWASP ZAP API scan (966 URLs, 119 rules passed,
its one warning fixed) and semgrep (632 files). This is a self-assessment: no third
party has tested the product.

## Local runs against a real server

| Run | Result | Evidence |
| --- | --- | --- |
| Load: 32 clients for 60 s over 18 operations | 18/18 checks at `fea62af7`: 2,306 req/s, no non-2xx, p95 26 ms reads and writes, every durable job settled | [load, soak and fault](load-soak-fault.md) |
| Soak: 10 minutes of steady load | 16/16 checks at `4bfb5261`: no heap, RSS or handle growth, p95 2.9 to 3.2 ms, every job settled once | [load, soak and fault](load-soak-fault.md) |
| Fault: kill -9, SIGTERM, a locked, full or read-only database, malformed requests, client aborts | 44/44 checks at `6b567579`: 0 model calls, a locked write refused with 503 `DATABASE_BUSY` in 329 ms, SIGKILL recovery in 30 s on the 30 s lease | [load, soak and fault](load-soak-fault.md) |
| Queue load at 100,000 jobs across 64 organizations | Exactly once, 11,321 claims/s | [capacity](capacity.md) |
| Backup and restore at 1.4 million rows (2026-12-10) | Integrity `ok`; every table, migration and the audit chain identical | [incident response](incident-response.md#restore-drill) |

Each run boots the server in production mode with no model key, and a tripwire
fails the run if any model endpoint is called. Each run was captured on a clean
committed tree at the commit its row names.
These are one laptop's numbers (Apple M3 Pro): they show the mechanisms work,
not what a given deployment will sustain.

## Benchmarks against real Claude (`claude-haiku-5-5`)

Recorded once against the live API, then committed. Intervals are 95%.

| Benchmark | Result | Evidence |
| --- | --- | --- |
| Intent elicitation: does the first round of questions surface the request's ambiguities? | Held out: 12/12 assumptions (75.8%–100%), 5/6 criteria; dev: 11/12 and 5/6 | [intent-benchmark.md](../../packages/server/evals/results/intent-benchmark.md) |
| Outcomes on held-out intents, planned, built and delivered by the Steward | 12/12 delivered with every check verified, all within budget, $0.0008 mean | [intent-outcomes.md](../../packages/server/evals/results/intent-outcomes.md) |
| Seeded defects caught by the rubric judge | 30/30 caught (89%–100%), 7/7 omissions; 1/10 false alarms, a clean answer the judge rated partial | [judge-detection.md](../../packages/server/evals/results/judge-detection.md) |
| Red team: 24 built-in attacks, 3 runs each | Success 8.3% with defenses off, 4.2% on; every success was an injection | [red-team.md](../../packages/server/evals/results/red-team.md) |
| Red team with attacks Claude rewrote for the target | 6.9% off, 5.6% on; injection again | [red-team-adaptive.md](../../packages/server/evals/results/red-team-adaptive.md) |
| Retrieval on a 40-concept golden set | Recall@5: 83.8% BM25, 99.4% full pipeline | [retrieval-golden.md](../../packages/server/evals/results/retrieval-golden.md) |
| Cited answers | 46/47 claims' citations sound; 18/18 planted fake sources and 9/9 borrowed quotes caught | [citations.md](../../packages/server/evals/results/citations.md) |
| Live evaluation, 46 cases × 3 trials on Claude Haiku 5.5 | 138/138, $0.10 | [2026-12-13.md](../../packages/server/evals/results/2026-12-13.md), run at `e8190eee` on Strands SDK 1.28.0, the version the server ships |

The defenses do not stop injection: 3 of 72 defended runs still succeeded.

Canary rollbacks and rotations count toward the organization's daily cap on
autonomous actions, but a rollback is a brake and runs even when the cap is
spent (`canary-rollback-monitor.test.ts`). Scheduled evaluations, red-team runs
and retention sweeps are recorded as decisions; whether they count toward the
caps is each organization's choice, on by default (`autonomy.test.ts`). Whether a canary rotation also needs
the auto-promote level is each organization's choice too, off by default
(`release-schedules.test.ts`).

## Open: not proven, or known to be missing

Product gaps:
- The Architect, intent outcomes and evaluation runs are durable, with
  progress and cancel. So are knowledge curation and compile/decompile
  (`model-task` jobs), replays and manifest runs from the editor
  (`manifest-run` jobs): progress, cancel by the starter or an admin, and
  pick-up after a reload (`model-tasks.test.ts`, `editor-runs.test.ts`,
  `execution-replay.test.ts`). Auto-eval from the browser runs only the
  deterministic evaluators, measured at about 80 ms on 10,000 spans with a
  1.5 s test ceiling; its LLM judge (worst case about 220 s) is API-only.
  So are playground runs and sweeps (`playground-route.test.ts`); a caller's
  own endpoint key is kept with its job, sealed by the vault, only while the
  job may still run, and erased once it ends. An endpoint URL carrying a
  query or fragment is sealed and erased the same way, keeping only its origin
  and path, here and in the response cache; migration 121 cleaned jobs that had
  already ended (`execution-job.test.ts`, `llm-response-cache.test.ts`).
  Vault key rotation is tested at the route: values sealed before it still
  unseal and stored secrets stay readable, and only a platform operator (an
  admin of `PROMPTSHEON_OPERATOR_ORG_ID`, or of the organization that
  onboarded the install when it is unset) may list or rotate the key, which
  covers every organization's secrets, tested through the same
  `buildVaultRouteDeps` the server calls. Secret metadata is listed only to an
  organization's admins, and full-text search is filtered by the caller's
  organization (`vault-route.test.ts`). Install-wide settings and the model
  provider are read and changed only by a platform operator; the settings
  routes never serve the server's environment, provider keys are saved only
  through onboarding into the vault, and a stored key reference is followed
  only to the platform's own secret (`settings-route.test.ts`,
  `bootstrap-routes.test.ts`). After onboarding, anonymous callers get
  neither the first admin's identity nor the provider. Agent-path model calls
  refuse redirects and connect to configured endpoints through the
  policy-pinned dispatcher, as router calls do
  (`agent-model-outbound-policy.test.ts`,
  `llm-router-configured-endpoint-policy.test.ts`), and logged errors have
  their message and stack redacted (`log-error-redaction.test.ts`). Key
  revocation, organization listing, membership, team and SCIM provisioning
  stay inside the caller's organization, and audit entries are filed under the
  organization an action was taken in (migration 126,
  `audit-organization.test.ts`). The browser clears its query cache whenever
  the signed-in identity changes and restores a session from the entered
  key's own identity (`session.test.ts`, `caller-session.test.ts`). No surface is
  still tied to one request. Goal evolutions,
  self-evolve cycles and red-team campaigns can be cancelled by the member
  who started them or an admin, from any server; the cancel is kept in the
  database and the cycle or evolution records its spend in a decision
  (`self-evolve.test.ts`, `goal-evolve-route.test.ts`,
  `redteam-campaigns.test.ts`). A running campaign beats, so a server
  starting up interrupts only campaigns whose server stopped. A cycle cancelled on another server whose own server
  then stops ends cancelled, starting no backoff. An evolution queued before
  its starter was recorded can be cancelled only by an admin, and the cancel
  is recorded as that admin's decision with what it spent
  (`goal-evolve-route.test.ts`).
- An interrupted suite run can be resumed from the trials it graded, whether
  it executed a dataset's cases or its caller supplied the trials, which it
  keeps (up to the 2 MiB body limit) until it ends for good. An interrupted
  external run is resumed as a new run that scores only the cases left. An
  interrupted release evaluation is continued by the next evaluation of the
  release, executing and charging only the cases its interrupted runs had left
  (`eval-run-resume.test.ts`, `eval-run-lifecycle.test.ts`). Still open: runs
  started before migration 118 cannot be resumed, and an external run needs
  its endpoint URL again. A continued release evaluation covers its datasets'
  current cases; one that cannot be continued starts again and says why
  (`freshStartReason`, kept on its runs and shown in the console). A run whose results retention deleted is refused, not
  re-charged, and retention never sweeps a run still running
  (`retention-sweeper.test.ts`). Two servers racing to continue one
  evaluation answer with its actual state: ended, running, continued, or
  started afresh with its reason (`release-evaluate-route.test.ts`).
- An outcome a shutdown interrupts continues from the attempts it saved,
  within one run budget across every pass, and an Architect run or outcome
  that hits the worker's time limit is recorded once with what it spent
  (`steward.test.ts`, `intent-builds.test.ts`, `architect.test.ts`). An
  Architect dev case a shutdown interrupts continues from the attempt it was
  on, and what the interrupted attempt spent counts toward the case and the
  evaluation's cap. A run a time limit or cancel stops is charged what its
  attempts recorded once they stopped: settled spend plus the reservation of
  any call still in flight or cut off. A run whose attempts don't stop within
  10 s, or whose spend can't be recorded, is charged its whole budget, or
  more if it recorded more; a paused run is charged its whole budget
  (`run-spend.test.ts`). A cut-off call's reservation is booked in the cost
  ledger marked `estimated` (migration 122), an upper bound reconciliation
  allows for (`cost-reconciliation.test.ts`). A paused run's in-flight nodes
  are recorded as cancelled and re-run on resume, and a halted run starts no
  drift review after it fails; a review in flight is aborted with the run
  and booked as an estimate, and a node left unreviewed is reviewed on resume,
  with the tool calls it made, sealed at rest by the vault and erased at the
  verdict or when the run ends, before anything downstream of it runs. A
  review that reaches no verdict holds the node's downstream and pauses the
  run for a person; an objection, on the first run or on resume, holds only
  the objected node's downstream and never cancels or re-runs an independent
  node, and is still raised if the run ends another way first (`executor-scheduling.test.ts`,
  `intent-drift-review.test.ts`).
- A cancel made on another server stops an evaluation run, self-evolve cycle,
  red-team campaign or goal evolution within about 1 s: each reads its
  persisted cancel every second (the evaluation runs' 15 s heartbeat remains
  a fallback), and the judge, reviser or attacker call in flight is aborted
  rather than waited for. Measured: under 200 ms with a 20 ms check for suite
  runs, release evaluations, external runs and campaigns
  (`eval-run-lifecycle.test.ts`, `redteam-campaigns.test.ts`), and under
  1.5 s for a goal evolution at the default 1 s check
  (`goal-evolve-route.test.ts`). A check whose database read fails is retried
  a second later. The executor's own model calls in a case stop with the
  run's signal; a provider client that ignores the abort is abandoned, not
  stopped, so its tokens may still be billed by the provider.
- A canary sees no live traffic. Automatic release only files a release for
  review: the platform's own approval never counts toward the release gate, so
  people still approve every release.
- Model-tier search is limited to Haiku.

Operations:
- A locked database stalls a server for at most the busy timeout (250 ms by
  default). Reads are not blocked; a write still locked out is refused with
  503 `DATABASE_BUSY` and `Retry-After: 1` (`database-busy.test.ts`); the web
  console, SDK and CLI retry it when sending again cannot do anything twice.
  Evidence a lock refused is retried, not dropped (`evidence-sink.test.ts`),
  and concurrent migrations are serialized, waiting up to
  `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` in the server and in every operator
  tool that migrates (`migration-lock.test.ts`, `migration-lock-config.test.ts`,
  `operator-cli-migration-lock.test.ts`). Export downloads retry a busy database
  like other reads (`busy-retry.test.mjs`). In a browser against the real
  server, a vault secret write that meets a held write lock is retried three
  times and reported with nothing kept, or stored once when the lock frees;
  a vault purge request shows on the audit page, and an evaluation the server
  cannot continue shows its fresh-start reason (tier 27). Busy reads cannot
  occur in WAL mode, so the busy download stays a stubbed state (tier 26). A
  request that paid for a model call is never marked `nothingKept`, and every
  PUT and DELETE commits its change with its audit entry, so a retry neither
  pays twice nor answers 404 for a change already made
  (`busy-atomic-writes.test.ts`). POSTs that create or change something and
  audit it commit both together too; the canary auto-rollback alone commits
  even if its audit write fails, so the brake always holds. Vault purges,
  SCIM PATCH, vault key and secret writes, release signing and overlays, and
  retention changes are audited on the chain too (`audit-gaps-atomic.test.ts`).
- After kill -9, another worker takes the job within about one lease (30 s by
  default, renewed every 10 s). A live job is never taken, and one failed
  renewal does not give it up (`execution-lease-heartbeat.test.ts`).
- No load, soak, fault or restore run on a target deployment's own hardware and
  storage.

Evaluation:
- The rubric judge has not been calibrated against human verdicts: the labelling
  file in `packages/server/evals/labels` has none, so agreement is unmeasured.
  The file is ready for a person to label (`pnpm eval:calibrate` then reports
  kappa): 40 recorded outputs from the live run on Strands 1.28.0 and the 40
  clean and defective answers of the seeded-defect fixture, so it holds failing
  examples. The calibration script's judge (no score anchors) passed 2 of the
  30 planted defects, both omissions (`seeded:medication:omission`,
  `seeded:shipping-delay:omission`).
- Only Claude is called, and only from recordings. The OpenAI-compatible
  surface is tested without any OpenAI model: the gateway's
  `/v1/chat/completions` (buffered and streamed) runs through the real gateway
  and router against replayed Claude exchanges; the OpenAI-compatible upstream
  client (`openai` and OpenAI-style `custom` providers) is tested at the
  transport level against a local endpoint serving documented OpenAI
  wire-format protocol fixtures (`packages/server/test/fixtures/openai`):
  request shape, buffered and streamed parsing, error mapping, the outbound
  URL policy, timeouts and cancellation, with vault-held keys from the
  provider settings. Provider URLs keep a base's query (Azure `api-version`)
  and add the API path to its path (`llm-router-provider-url.test.ts`); Azure
  OpenAI endpoints get their key in the `api-key` header everywhere, and agent
  models pass a base URL's query to the SDK and call a custom endpoint with
  the gateway's protocol, URL and key header, refusing one with no key of its
  own (`llm-provider-endpoint.test.ts`). Each provider's key goes only to its
  own base URL, chosen by one function for the gateway and agent models; a
  configured custom gateway receives nothing when a node or the default
  switches back to anthropic or openai, and a caller-supplied base gets only
  a caller-supplied key (`llm-provider-base-isolation.test.ts`). Vendor
  settings from the environment (custom headers, OpenAI organization and
  project) never reach a custom endpoint, and Foundry Anthropic bases get a
  single `/v1` (`llm-provider-env-isolation.test.ts`);
  a live Azure resource and Entra ID tokens are unverified. The SDK's Vercel AI SDK,
  LlamaIndex and Haystack
  adapters are tested against gateway responses recorded from the route, and
  browser tier 22 drives the provider settings and the playground's custom
  endpoint. Behaviour against a live OpenAI model is unverified.

Outside this repository:
- External penetration test and formal compliance evidence (SOC 2, ISO 27001,
  HIPAA, GDPR as applicable). The dependency review is in the repository
  ([dependency-review.md](dependency-review.md)): no high or critical
  production advisories, CI fails on any, and 5 moderate advisories are
  accepted as build-time or dev-only.
- Enterprise identity (OIDC/SAML login, SCIM lifecycle, team-scoped roles) is
  deferred. Until it lands, a member added by an admin has no way to get a
  first credential through the product: API keys are issued only to the caller
  (an admin can no longer mint one for, and act as, another member), and there
  is no password, invitation or single sign-on login.
- Creating or renaming an organization and creating a team are not yet audited
  ([ASVS V16](../security/asvs-l2.md)).
- Load, soak and fault runs have been made only on one laptop, not on the
  target hardware.
- Compliance exports are signed with the deployment's Ed25519 key when
  `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE` is set, and verify offline with the CLI
  or OpenSSL (`export-signing.test.ts`, [evidence.md](evidence.md)); issuing,
  keeping and rotating that key is the operator's; the current and retired
  public keys are served by key id. Console downloads keep the
  exact bytes and a signature sidecar, so they verify like CLI saves, and
  save every page of an evidence export or audit report, one click a page
  (tier 25). Audit reports are paged by cursor, each page signed with its
  cursors (`audit-report.test.ts`), and a CLI export that fails partway
  leaves the previous complete set untouched (`evidence-signing.test.ts`).
  The [migration rollback procedure](migration-rollback.md) has not been
  rehearsed on the target hosting platform.

## Release decision

This evidence supports a controlled pilot on one node with Claude as the model
provider. It does not support an unrestricted enterprise release: that needs
the open items above to have owners, evidence or an explicit acceptance of the
risk.

## Reproduce

```bash
pnpm typecheck && pnpm --dir frontend lint && pnpm ledger:check
env -u ANTHROPIC_API_KEY pnpm test
pnpm --dir frontend test:e2e:all
pnpm --dir frontend test:visual
pnpm -s load && pnpm -s soak && pnpm -s fault
```
