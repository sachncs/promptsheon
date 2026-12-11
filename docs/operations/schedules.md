# Schedules

A schedule fires a cron expression against one release in a workspace. Three
kinds exist: `eval`, `release-rotation` and `self-evolve`. The scheduler polls
every 10 seconds, runs the handler of each due schedule and then moves it to
its next cron slot, whether the fire succeeded, skipped or failed. A failed
fire is reported on the event stream and in the server log; it does not repeat
until the next slot. A schedule whose kind has no handler is disabled.

Every handler resolves the organization from the schedule's workspace and only
reads or changes rows of that organization.

## Rules shared by all kinds

- Skip: the situation is expected to clear by itself (a run already in
  progress, nothing to judge yet). The fire is logged and the next slot tries
  again.
- Fail: an operator has to change something (a deleted release, a missing
  dataset, an invalid manifest, a refused promotion). The handler throws, the
  fire is reported as an error and the schedule keeps its cron.

## eval

Evaluates the schedule's release. The release's own manifest is executed
in-process through the manifest executor, once per dataset case, for every
dataset of the release's capability. Executions carry the release's
organization, so cost caps and the execution ledger apply. Outputs are scored
with the manifest's primary scorer (or its first scorer, or `deterministic`).

One eval run is recorded per dataset with per-case results, final status and
score, exactly like a run created through the eval API. The
[release gate](release-gate.md) judges the newest finished run and the canary
monitor watches it.

| Situation | Outcome |
|---|---|
| An evaluation of the same release is already running | Skip |
| The release no longer exists | Fail |
| The manifest is not valid JSON or not a valid manifest | Fail |
| The capability has no datasets, or a dataset has no cases | Fail |
| The manifest names an unknown scorer | Fail |
| A case fails to execute or score | Recorded as a failed case, not a failed fire |
| A dataset could not be scored at all | Its run is marked `error`; the fire fails after the other datasets finish |

### Score drift

After a scheduled evaluation, each finished run is compared with the median
score of the same release's last five finished runs on the same dataset. When
it falls more than 0.1 below that median (with at least three earlier runs to
compare against), the server logs `scheduled evaluation scored below the
release baseline` and sends the release's organization a `status` event with
`kind: "score_drift"`, the run, its score, the baseline and how many runs the
baseline used. The release's manifest is fixed, so a drop like this points at
the model or a tool behaving differently; the alert fires even when the run
still passes, before the release gate would notice.

## release-rotation

Progressive canary delivery. Each fire judges the release with the same rule as
the release gate (newest finished evaluation, score at least 0.7).

| Situation | Outcome |
|---|---|
| Release is not a canary | Skip |
| No evaluation yet, or the newest is still running | Skip |
| Newest evaluation failed or scored below the floor | Skip; the canary rollback monitor owns rollback |
| Newest evaluation passed | Raise the canary by 25 points |
| The raise reaches 100%, or the canary already sits at 100% | Promote to `active` |
| Promotion refused (approvals, signature, evaluation gate) | Fail |
| The release changed while it was being rotated | Skip |

A raise is recorded as a canary-to-canary release transition and a
`release.canary` audit entry. Promotion goes through the release service, so
the two-approver rule, the evaluation gate and the signature gate all apply,
and the previous active release is retired in the same transaction. Both are
attributed to the system actor; the schedule id is in the reason. Pair a
`release-rotation` schedule with an `eval` schedule on the same release so
there is fresh evidence to judge.

## self-evolve

Starts a [self-evolve](self-evolve.md) cycle for the release's capability.

| Situation | Outcome |
|---|---|
| Cooldown, a cycle in progress, or revision limit reached | Skip |
| Self-evolve disabled, no active release, missing dataset, invalid manifest | Fail |
