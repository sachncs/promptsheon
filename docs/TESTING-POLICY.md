# Testing and flaky-test policy

Promptsheon treats a flaky test as a reliability defect, not as a reason to
retry CI until it passes.

## Required test behaviour

- CI does not automatically retry failed tests.
- A failed test blocks the workflow until the failure is understood or the test
  is explicitly quarantined.
- Every quarantined test must have an owner, a tracking issue, the observed
  failure mode, and a removal deadline.
- Quarantine is temporary and must not reduce the required quality gate without
  an explicit engineering-lead decision.
- New tests must cover the failure path they are intended to protect, not only
  the successful response.

## Quarantine process

1. Reproduce the failure locally and in a clean checkout.
2. Classify it as a product defect, test defect, environment defect, or genuine
   nondeterminism.
3. Fix the product or test defect immediately when possible.
4. If quarantine is unavoidable, add an entry to
   [`docs/baseline/flaky-tests.md`](baseline/flaky-tests.md).
5. Assign an owner and issue, then set a deadline no more than 14 days away.
6. Remove the quarantine entry when the test is deterministic and green.

## Failure budget

The current failure budget is zero: there are no approved quarantined tests.
Any exception must be visible in the register and reviewed before merge.


## Mutation testing

Line coverage shows that code ran, not that a test would notice it change.
`pnpm --filter @promptsheon/server mutation` runs Stryker over the modules
where an unnoticed change costs money or security: cost caps, the tool-loop
spend guard, the outbound URL policy and the eval-suite pass rule and gate.
It runs only the tests that cover them (`vitest.mutation.config.ts`), takes
about 15 minutes in CI in its own Mutation Testing job, and fails below an
85% mutation score. `pnpm --filter @promptsheon/server mutation:access` does
the same for the access-control middleware (`stryker.access.config.mjs`, with
the access tests in `vitest.mutation-access.config.ts`) as a second entry of
that job. The two stay separate because each static mutant runs every test of
its run: adding the thousand-call access matrix to the first run made it
outgrow the job's limit.

The mutants that survive are equivalent or cosmetic. Examples are a
bracket-stripping pattern that behaves the same on every valid address, and
the dispatcher cache, which changes connection pooling, not behaviour. When
adding a module to `mutate`, add its tests to the mutation config and kill
every surviving mutant that changes behaviour.

## Test tiers

Model behaviour is tested in four tiers. Only the first three run in
`pnpm test`, which needs no network and no credentials.

| Tier | What it proves | Run | Cost |
|---|---|---|---|
| Recorded Claude | Executor, planner, compiler, curator and evolver code running the production Strands `AnthropicModel` and router against Claude exchanges recorded from the real API (`packages/server/test/claude-cassettes`) and replayed by the local endpoint in `packages/server/evals/claude-replay.ts`. A request with no recording fails, so prompt drift is caught. Provider failures (429, 529, slow answers) are injected as transport faults, never as invented model output. The browser suite replays its own recordings (`frontend/tests/e2e/claude-cassettes`) the same way | `pnpm test`, `pnpm --dir frontend test:e2e` | none |
| Replay fixtures | Recorded live runs (`packages/server/test/replay/fixtures`) played back through the real executor, asserting the same trajectory checks | `pnpm test` | none |
| HTTP cassettes | Raw provider exchanges (`packages/server/test/cassettes`) played back through the real router: the request it sends must match the recording, and its wire parsers must read the provider's real completion and stream bodies, including truncation | `pnpm test` | none |
| Live evals | The real model on 46 cases (31 `dev`, 15 `heldout`) with trajectory checks and Wilson intervals | `pnpm --dir packages/server eval:live` | spend, capped |

Rules:

- Model output in tests always comes from a recording; no test may fake a
  model, a stream or a model response. Record a missing exchange locally with
  `PROMPTSHEON_CLAUDE_RECORD=1` (Haiku only, admitted by the spend ledger,
  refused in CI), keep model input deterministic so the recording matches on
  every run, and review the new cassette.
- Live evals are never part of `pnpm test` and never run on push. In CI the
  `live-evals` job runs only when CI is dispatched by hand with
  `run_live_evals` ticked, with the `ANTHROPIC_API_KEY` repository secret;
  any other dispatch, such as regenerating visual baselines, spends nothing.
- Every live call is admitted by `evals/ledger.ts`, which refuses a call whose
  worst case would pass the $3.00 cap and persists cumulative spend. Use
  `claude-haiku-5-5`. Re-record a fixture (`pnpm eval:record`) only after an
  intentional behaviour change and review the fixture diff.
- Tune prompts against `dev` cases; read `heldout` only to confirm.
- A recorded fixture or cassette must never contain a key; both recorders
  refuse one, and cassettes never record request headers.
- Re-record cassettes (`pnpm --dir packages/server eval:cassettes`, four
  Haiku calls through the spend ledger) only when the provider's wire format
  or the router's request intentionally changes. Cassettes exist for
  Anthropic only: no OpenAI key is configured to record one.

Details and commands: [`docs/evaluation/README.md`](evaluation/README.md).

## Browser tests

The functional browser suite (`frontend/tests/e2e`) covers every route,
the journeys, and a WCAG 2.2 A and AA scan of every route in the light
and dark themes (`tier-16-axe.spec.ts`). One run covers one browser on a
fresh database, because the journeys assert a fresh install:

- `pnpm --dir frontend test:e2e` runs Chromium;
  `PROMPTSHEON_E2E_BROWSER=firefox` or `webkit` picks another.
- `pnpm --dir frontend test:e2e:all` runs all three in turn and fails if
  any fails.
- CI runs each browser as its own job.

Visual baselines of the key screens (`frontend/tests/visual`) are kept
per platform and browser. Run them with `pnpm --dir frontend test:visual`;
after an intentional UI change, add `--update-snapshots`. CI compares
against Linux baselines taken in the official Playwright image. To
regenerate them, dispatch the CI workflow with `update_visual_baselines`,
then review and commit the uploaded images. Baselines taken on a laptop
are never used in CI.

## Requirements ledger

Every route file, endpoint, page, agent, scheduler, the CLI and the SDK
belongs to a requirement in
[`docs/requirements/requirements.json`](requirements/requirements.json).
`pnpm ledger:generate` reads the tests, Playwright journeys and committed
eval reports for each one and writes
[`docs/requirements/ledger.md`](requirements/ledger.md). CI runs
`pnpm ledger:check`, which fails when a new surface has no requirement, a
requirement has no evidence, the ledger is stale, or a listed known gap
has since gained a test (so the list of gaps only shrinks).
