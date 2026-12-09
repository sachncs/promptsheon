# 10 — Agentic production readiness

Status: active (started 2026-12-09). Complements plans 02, 04, 05, 06 and 09
with evidence from a code-level audit of the agent runtime.

## Why this plan exists

Every agent-facing test ran against `SimulatedModel`, which echoes the user
input as one text block. It never emits tool calls, multiple turns,
truncation, refusals, provider errors or malformed output, and the planner,
compiler and evaluators short-circuit when the provider is `simulated`. CI was
green by construction for everything agentic. A read-only audit of seven areas
(executor, LLM layer, planner, evaluation, evolution, security, test
infrastructure), followed by an adversarial completeness review, produced the
findings below. The first defect — `createModel` silently returning
`BedrockModel` for every real provider — was fixed in `d19bfaf`.

## Correctness contract

| Kind | Examples | Proven by | Gate |
|---|---|---|---|
| Decidable | DAG order, data flow between nodes, checkpoint/resume, cancellation, cost arithmetic, authorization, guardrail enforcement, provider response parsing | Deterministic tests with scripted models and recorded fixtures | Every PR |
| Statistical | Agent reaches the goal, judge agrees with humans, evolution improves held-out score | Repeated live runs with Wilson intervals, judge calibration (Cohen's κ) | Manual dispatch, budget-capped, never a merge gate |

A live result is only comparable with another if it records the pinned model
id, prompt hash, temperature, SDK and Node versions, and price-table version.

## Findings

"Confirmed" means a second reviewer re-read the code.

### Model and provider layer
- **Fixed (`d19bfaf`):** real providers never loaded (ESM `require`, missing
  SDK peers).
- Three different hard-coded GPT-4 cost formulas (`router.ts:149`,
  `gateway.ts:457`, `executor.ts:249,423`, `metrics-hooks.ts`); no model is
  priced, so every cost cap and budget is wrong.
- `stop_reason` never read; truncation, refusal and `tool_use` responses are
  returned and cached as success; `max_tokens` fixed at 1024.
- No retry or `retry-after`; errors lose HTTP status, so a 400 can open the
  provider breaker; caller `signal` replaces the timeout instead of combining.
- Anthropic SSE parser ignores `event: error` and ends before `message_stop`;
  the gateway replaces streamed usage with estimates and caches truncated
  streams; cache-token usage fields are not parsed.

### Executor
- **Confirmed:** durable jobs complete and traces finalize as `success` when
  the executor returns a `failed`/`cancelled` trace.
- **Confirmed:** post-guardrail `block` is computed and ignored.
- **Confirmed:** tool authorization fails open without `invokeTool`
  (`node-builder.ts:108`); the default org authorizer allows everything.
- Downstream nodes never receive upstream output; edge mappings are unused.
- Cancellation inside a node is reported as `failed`; failed checkpoints are
  never written; block paths emit no SSE event.
- `ExecutionWorkError` is never retryable, so transient 429/5xx fail jobs.
- Side-effecting tools re-run after crash or lease expiry (no idempotency key).
- Cost leaks on failure paths; cost-cap check races parallel branches.
- Red-team scan only runs when a cost cap exists; its message prints
  `[object Object]`.
- `require` in `node-builder.ts` crashes the tool path in the built ESM output.
- Durable `toManifest` maps every guardrail to an empty `blocklist`.

### Planner and compiler
- All planner agents use structured output but `plan()` reads only text
  blocks, so a real model likely always lands in the silent fallback.
- Fallback hides failure (HTTP 200, goal `Process input`); no DAG validation of
  LLM output; agents shared across requests accumulate history.
- Compiler LLM failures surface as raw 500; the planner `Swarm` is dead code.

### Evaluation and statistics
- `llm_rubric` grader passes without calling a model.
- Trajectory judges never receive tool calls or a transcript.
- z-test declares 3/3 vs 0/3 significant (Fisher p = 0.10); error outcomes are
  counted inconsistently; Bayesian quantiles use a lexicographic sort.
- Judge parsing aborts the run on fenced JSON; one failed case kills the run;
  three duplicate judge stacks; temperature never set.
- Suite passes on weighted score ≥ 0.5 even when a hard grader fails.

### Evolution and release
- **Confirmed:** self-evolve routes pass empty evals and an environment name as
  the manifest hash; guard settings are never read; every revision is
  labelled `promoted` without evaluation.
- **Confirmed:** goal-evolver judge outage scores a manifest 1.0 (fail open).
- **Confirmed:** goal-evolve route loads manifests without org scoping.
- Evolver cost budget counts only the baseline; same dataset for baseline and
  candidate (reward hacking); proposals self-report `passed` from a trace id.
- Release gate accepts any historical pass while the canary monitor reads the
  newest run; rollback without an active peer leaves the canary live.

### Security
- SSRF validator misses IPv4-mapped IPv6, DNS rebinding and redirects.
- Redaction misses JSON-quoted secrets, bearer tokens and `sk-ant-` keys.
- Tool breakers shared across tenants; tool outputs unbounded, unscanned and
  unaudited; `new RegExp` on manifest config (ReDoS); `llm-judge` guardrail is
  a no-op.

### Test infrastructure
- 869 tests pass, but several fixtures use a stale config shape and run with an
  undefined provider; no shared helpers; no coverage; `cli` and `sdk` suites
  never run in `pnpm test` or CI; Playwright specs without a `tier N:` title
  never run in CI.

## Work plan (ordered by dependency and risk)

Each workstream owns a disjoint set of files, adds failing tests before the
fix, runs typecheck and tests, and lands atomic commits on `master`.

1. **Live contract probe** (< $0.05): planner structured-output location,
   Strands tool round trip on Haiku, truncation `stop_reason`, verified price.
2. **Foundation:** shared test helpers and migrated fixtures; `ScriptedModel`
   (text, `toolUse`, structured output, truncation, errors, delays) and a
   scripted `ModelAdapter`; one pricing registry with verified prices; coverage
   report; `cli`/`sdk` in `pnpm test` and CI.
3. **Fix-then-pin (parallel):** LLM layer, executor, planner/compiler,
   evaluation/statistics, evolution/release, security — the findings above,
   each with a regression test.
4. **Spend ledger:** persistent, computed from provider usage × price table,
   pre-flight estimate, per-run ceiling, cumulative hard stop at $12.
5. **Record and replay** (≈ $1–2): HTTP cassettes for the router stack and
   model-level cassettes for Strands; scrubbed of keys and canaries; replayed
   in CI.
6. **Trajectory assertions** over `ExecutionTrace` (order, counts, forbidden
   and required tools, argument schemas, end state) and Stryker on executor,
   guardrails and graders.
7. **Judge calibration and live evals** (≤ $8): agent contracts, 40 task cases
   split dev/held-out, three Haiku trials per case, Wilson intervals, judge κ
   against human labels, one held-out evolution run, ledger reconciled with
   the Anthropic Console. Lives in `evals/`, outside `pnpm test`.
8. **Adversarial and fault injection:** provider faults (429 with
   `retry-after`, 529, mid-stream error, hang), crash between tool return and
   checkpoint, abort mid-tool, failing parallel sibling, judge outage, indirect
   injection via tool results, canary-token exfiltration scan of the database.
9. **Dead code and resilience sweep:** unused code found by the audit and by
   static analysis; built-dist smoke test on the target Node version.
10. **Documentation and site:** TSDoc for touched exports; README, testing
    policy (deterministic / replay / live tiers), API docs, runbooks,
    changelog, `.env.example`; site pages and product claims aligned with
    measured behaviour.
11. **Release gate:** replay trajectory suite and coverage in CI, live evals as
    a dispatch-only job, release checklist with linked evidence, restore and
    rollback drill on a real database.

## Budget

$15 hard limit on the development key; Haiku only; planned spend ≈ $8–10;
ledger hard stop at $12; reconciled with the Anthropic Console.
