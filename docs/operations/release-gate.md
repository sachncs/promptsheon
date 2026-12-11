# Release gate and canary rollback

## The newest-evaluation rule

`assessEvaluationHistory` (`application/release-evaluation.ts`) is the single
rule for judging a release. Both the promotion gate and the canary monitor use
it, so they cannot disagree.

1. Take the release's evaluation runs, newest start time first.
2. The newest run that is not `running` decides.
3. It is healthy only when its status is `passed` and its score is at least
   0.7. Otherwise the verdict is `fail`.
4. With no finished run the verdict is `pending` (a run is still going) or
   `none` (never evaluated).

An older pass therefore cannot outvote a later failure, and a run in progress
is neither a pass nor a failure.

Activation also requires the maker-checker approval gate and, where signing is
required, a valid signature. Mutation proposals, including those filed by
self-evolve, pass the same gate as a human edit.

The approval gate needs approvals of the release's manifest from at least two
distinct users, neither of them the release's creator
(`POST /api/manifests/:hash/approve`). A transition without them answers
`409 APPROVAL_REQUIRED` with the reason, for example
`insufficient approvers (1/2)`. The rule has no bypass, so a single-user
development setup must create two further users to activate a release.

## Judge votes

LLM-judged evaluations decide pass or fail by majority over
`PROMPTSHEON_JUDGE_VOTES` independent judge calls (default 3, odd, at most 9).
The verdict's score is the median score of the majority, so it always sits on
the same side of the 0.5 pass line as the outcome. When the votes split, the
stored reasoning starts with how many agreed, for example `2 of 3 judge votes
agreed.`, so a borderline release is visible in its evaluation. Every vote must
return a valid verdict; one unusable reply fails the evaluation rather than
deciding it on fewer votes. Each vote is a billed call under the cost caps.
The sampled trace auto-evaluation keeps a single judge call.

## Canary rollback

`CanaryRollbackMonitor` polls every canary release (60 second period) and calls
`CanaryRollbackService.assess`. A `fail` verdict rolls the release back to the
previous release in one transaction, records a transition attributed to the
system actor, and writes an audit entry naming the evaluation that triggered
it. `pending`, `none` and `pass` take no action. A rollback that fails is
reported as `no_action` and logged, so one bad release cannot stop the sweep.

To roll back by hand use `POST /api/releases/:id/rollback`.
