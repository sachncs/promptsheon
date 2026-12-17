# Feature briefs (2026-12-16)

Phase 4 of the readiness plan. Each brief is work that is too large or too
open to fold into a fix: a missing capability, or a design choice the product
owner should make. They come from the UX task walks
([`docs/ux/task-walks-2026-12-14.md`](../ux/task-walks-2026-12-14.md)), the
quota work, and the limits the canary and precondition features left
documented. Sizes: **S** about a day, **M** a few days, **L** a week or more.

Nothing here is started. Each brief ends with the decision it needs.

## 1. Intent settings at build and run time (N6) — M (done 2026-12-17)

**Problem.** An intent can declare settings its agent needs (the Review
tagger's go-live cutoff). Nothing asks for them: the Run task form offers only
the input channels, so the built agent stops on every attempt ("Configuration
failure … the go-live cutoff setting was not available to this run") and the
outcome ends *Incomplete*. A first-time builder cannot get a result.

**Proposal.** Extract declared settings into the intent's structured plan,
ask for them once when the agent is built (stored per capability version,
secrets through the vault), show them on the intent page, and pass them to
every run. A run whose settings are missing is refused before any model call,
naming the setting.

**Decision.** Settings fixed per build (a new version to change them), or
editable per run?

## 2. Suites run datasets through the agent (M8) — M (done 2026-12-17)

**Problem.** An eval suite takes thresholds and a regex and grades JSON the
person pastes. The dataset just built cannot be run through a suite, so
suites and release evaluations are two unrelated systems.

**Proposal.** A suite picks one or more datasets; *Run* executes the
capability's current version on each case (sealed cases stay admin-only) and
grades with the suite's scorers, writing a normal eval run.

**Decision.** Keep pasted-output grading as a second mode, or remove it?

**Outcome.** Both modes. A suite names its datasets (`PUT /api/eval-suites/:id/datasets`), and
`POST /api/eval-suites/:id/evaluate` runs the active release on every case and grades each answer
with the suite's graders; each dataset's run is recorded with source `suite`. Pasting stays, as
"Grade pasted outputs".

## 3. One version system for prompts (M4) — L (done 2026-12-17)

**Problem.** Capabilities version manifests; repositories version files with
branches, merge requests and review. They are not linked: a prompt merged to
`main` does not change what the capability runs, so review protects nothing
the agent executes.

**Proposal.** A capability may be bound to a repository path. Merging to the
bound branch creates a capability version from the merged files (through the
same validation and security scan as `POST /api/manifests`), and the version
links back to its commit. Both pages show the link.

**Decision.** Bind (both systems stay) or retire one of them?

**Outcome.** Bound. An approver or admin binds a capability to one file of a
repository branch (`PUT /api/capabilities/:id/repo-binding`, audited; one
binding per capability, one capability per file). A `.json` file holds the
whole manifest; any other file holds the system prompt, applied to the newest
version. A merge (or direct commit) that changes the file makes the next
version, recording its commit and path. A change whose file fails validation
or the security scan is refused before the branch moves (422
`CAPABILITY_SYNC_FAILED`), and the merge request page says why beforehand.

## 4. Run preview with input (M11) — S (done 2026-12-17)

**Problem.** Run preview always sends a fixed support-triage sentence, whatever
the agent does.

**Proposal.** An input form built from the manifest's input schema, prefilled
from an accepted example or the last run.

**Decision.** None needed beyond go-ahead.

## 5. Provider status in Settings (M12) — S (done 2026-12-17)

**Problem.** After onboarding, Settings never says the model provider is
connected; it shows free-text model fields and a raw `vault://` reference.

**Proposal.** A provider card: status from the last call, *Test connection*
(one tiny Haiku call through the cost ledger), *Replace key*.

**Decision.** May *Test connection* spend (a fraction of a cent per press)?

**Outcome.** Settings has a Model provider card: whether a key is stored, the model, and the last
call's outcome (`GET /api/provider/status`). *Test connection* spends one `max_tokens: 16` call
through the spend gate (`POST /api/provider/test`).

## 6. Quota: concurrency, run caps and evolution budgets — M (done 2026-12-17)

**Problem.** Four gaps remain from the quota work:
- a person with a quota can start any number of manifest runs at once; each
  holds the whole remaining allowance, so the second waits or is refused;
- there is no per-run token cap, only the person's daily allowance;
- a goal evolution's `costBudget` is checked but not reserved, so concurrent
  evolutions can overspend it;
- when a reservation no longer fits by the time the worker starts the run, the
  attempt fails with a 500 instead of a quota refusal.

**Proposal.** Reserve a per-run cap (configurable, default a fraction of the
daily allowance) instead of the whole remainder, which allows concurrency;
reserve evolution budgets the same way; map a late reservation failure to
`USER_QUOTA_EXCEEDED`.

**Decision.** The default per-run cap.

**Outcome.** A run without its own ceiling holds at most `runCapPercent` (default 25%) of each daily
limit, settled against actual spend when it ends. Goal evolutions reserve their `costBudget` the
same way. A run refused when a worker starts it fails `USER_QUOTA_EXCEEDED` without a model call
and answers **429**, like every other quota refusal, rather than the 409 first proposed.

## 7. Canary judged on live traffic per segment — M (done 2026-12-17)

**Problem.** A canary's rollback and rotation read evaluation runs only. Live
requests routed to it are recorded against it, but their outcomes are not
scored, so a canary that fails only for one segment's real traffic is not
caught.

**Proposal.** Score a sample of the canary's live runs (and the stable
release's runs for the same segment) with the release's scorers, and let the
monitor compare the two within the window.

**Decision.** Sampling rate (each sample is a judged model call).

**Outcome.** Each canary scores a sample of its live runs (default 5%, set per canary) and of its
stable release's runs in the same segment with the release's scorers, through the cost caps. A
failing or regressed evaluation still decides first; otherwise a canary that regresses against
stable on live traffic is rolled back (`GET /api/releases/:id/canary-live`).

## 8. Stronger precondition isolation — M (done 2026-12-17)

**Problem.** Preconditions run without a shell, with an empty environment and
an allow-list, but as the server's user with its filesystem and network.
Eval suites, release evaluations, red-team runs and self-evolve cycles are not
gated, and an SSE run refused by a precondition closes the stream without a
reason.

**Proposal.** Run preconditions as a dedicated user (or in a container where
one is available), gate the remaining entry points, and send an SSE error
event naming the failed precondition.

**Decision.** Container isolation required, or a dedicated user enough?

**Outcome.** A dedicated user. `PROMPTSHEON_PRECONDITION_USER` names the account preconditions run
as, and the server refuses to start if it cannot switch to it. Suite runs, release evaluations,
red-team campaigns and self-evolve cycles check preconditions before anything executes.

## 9. Names everywhere, and editable dataset cases — S (done 2026-12-17)

**Problem.** A release's Approvals and Audit tabs still show user ids and do
not list the votes (m12); the eval run page names its dataset by id; a dataset
case cannot be edited, only removed and re-added.

**Proposal.** Server-side joins for actor names on those lists, the vote list
on the audit tab, and `PUT /api/datasets/:id/cases/:caseId` (admin-only for
sealed datasets, audited).

**Decision.** None needed beyond go-ahead.

## Already decided, not briefed

- Member onboarding waits for SSO (decision 2026-12-14).
- The OpenAI path stays unverified against the live API; no spend on OpenAI.
- Hardware load tests, a penetration test and an external audit are not
  arranged (recorded in
  [`docs/operations/release-readiness.md`](../operations/release-readiness.md)).
