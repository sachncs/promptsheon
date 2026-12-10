# Supported capability matrix

Measured on 2026-12-10 from the current repository. "Verified by" names what
actually checks the claim.

## Supported product surfaces

| Surface | Location | Status | Verified by |
|---|---|---|---|
| Shared contracts and validation | `packages/shared` | Supported | 46 tests |
| Fastify HTTP API | `packages/server` | Supported | 1352 tests, `pnpm check:api` against the running server |
| SQLite repositories and migrations | `packages/server/src/repos`, `packages/shared/db/migrations` (74 migrations) | Supported | repository and migration tests |
| Model providers | `packages/server/src/llm` | Anthropic, OpenAI, Bedrock and custom OpenAI-compatible endpoints; typed errors, bounded retries, stop reasons | tests replaying recorded `claude-haiku-5-5` exchanges; live evals on `claude-haiku-5-5` only |
| Cost control | `llm/pricing.ts`, `hardening/cost-caps.ts`, `repos/cost-ledger.ts` | Single price table (`claude-haiku-5-5`), per-call and rolling daily caps, persistent ledger | cost-cap and ledger tests |
| Executor | `agents/executor` | DAG execution with tool loop, guardrails, tool-output screening, egress checks | recorded-Claude tests, 40 replay fixtures, live evals |
| Planner and compiler | `agents/planner`, `agents/compiler` | Structured output with validation; a malformed plan degrades to a flagged single-node plan | live evals 21/21 planner trials; an earlier run had 3 of 21 degrade, two from DAG nodes that missed the sub-ideas, which the DAG stage now sends back to the model for repair, and one from the eval harness's 4,096-token cap (production calls default to 8,192) |
| Evaluation and release gate | `application/release-evaluation.ts` | Newest completed run decides, floor 0.7; shared by promotion gate and canary | release and canary tests |
| Experiments | `analysis/significance.ts` | Fisher exact test, Wilson and Newcombe intervals, Bonferroni, Bayesian summary; no winner without enough conclusive cases | analysis tests |
| Self-evolve | `application/self-evolve-service.ts` | Governed cycles on the goal evolver that file mutation proposals; nothing activates automatically | service, monitor and route tests |
| TypeScript SDK | `packages/sdk` | Supported integration surface | 15 tests |
| Operator CLI | `packages/cli` | Supported integration surface | 28 tests |
| Next.js console | `frontend` | Supported product console | Next build, lint, Playwright tier |
| Public product site and docs | `site` | Supported public surface | Astro check and build |
| Docker image | `Dockerfile` | Supported deployment surface | CI Docker build, readiness smoke, built-server smoke |

## Bounded or incomplete

| Area | Classification | Note |
|---|---|---|
| Autonomous improvement | Proposals only | Self-evolve never activates a release; approval and the release gate still apply |
| Schedules | One handler | Only the `self-evolve` kind has a handler; other kinds are disabled on first fire |
| Live model coverage | One priced model | Only `claude-haiku-5-5` has a verified price and live eval evidence |
| Judge calibration | Pending | Human labels for the LLM judge are not yet collected, so kappa is unreported |
| SQLite scale-out | Single node | Persistence baseline, see [reliability](reliability.md) |
| Public API versioning | Unversioned `/api` | Policy in `docs/API-COMPATIBILITY.md` |
| Throughput targets | Baselines only | Production SLOs not accepted |

## Removed from supported scope

- The experimental VS Code extension workspace.
- Direct browser access to server secrets.
- Route-level repository escape hatches for application workflows.
- Production KMS adapters for AWS Secrets Manager, Vault and Doppler; only the
  `Kms` interface exists.

## Verification commands

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm knip
pnpm --dir frontend lint
pnpm --dir frontend build
pnpm --dir site exec astro check
pnpm --dir site build
pnpm check:docs
pnpm check:claims
```
