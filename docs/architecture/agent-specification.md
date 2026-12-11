# Immutable agent specifications

`AgentSpecification` is the source of truth for an agent definition.
It is a strict, versioned Zod contract in
`packages/shared/src/agent-specification.ts` and contains role, objective,
prompt, context, guardrails, capabilities, permissions, model/routing policy,
execution, memory, evaluation, resource budget, and lifecycle policy.

## Content addressing

The content address is the lowercase hexadecimal SHA-256 digest of the UTF-8
canonical JSON representation. Canonicalization applies the schema defaults,
trims and NFC-normalizes strings, normalizes CRLF to LF, sorts object keys
recursively, preserves array order, and excludes runtime metadata such as
revision timestamps. The algorithm is implemented by
`canonicalizeSpecification()` and `hashAgentSpecification()`; consumers must
not hash an ad-hoc serialization.

The CAS stores the canonical bytes atomically: a unique temporary file is
written, flushed with `fsync`, and renamed into the sharded object path. Reads
recompute the SHA-256 digest and reject corruption. Identical content is stored
once even when concurrent callers create the same revision.

SQLite stores tenant-scoped revision metadata in `agent_specifications`:
workspace, parent hash, author, change reason, lifecycle status, and timestamps.
Publishing updates only that metadata row; the CAS content has no update path.
Use `create`, `validate`, `get`, `diff`, `lineage`, and `publish` through the
workspace-scoped API or the SDK/CLI workflows.

`validate` and `create` also refuse, with `MODEL_UNPRICED`, a specification
whose model has no verified price, because the executor's cost cap would
refuse every run of it. Setting
`llm.allowUnpricedModels` lifts both checks together.

They refuse, with `GUARDRAIL_UNENFORCEABLE`, an `input`, `output`, `content`
or `policy` guardrail the executor cannot check: one whose `config` has no
`pattern` (regex), `terms` (blocklist) or `allowedKeys` (schema), or whose
pattern could backtrack catastrophically. Free-text rules would need an LLM
judge, which is not implemented, so such a guardrail could only fail every
run. `tool` guardrails are enforced by `permissions.allowedTools` and may be
free text.

## Tool permissions

Every tool call an agent's run makes is decided by the Cedar policy in
`packages/server/policies/promptsheon.cedar` before anything about the call
is journaled or run. The run is an `Agent` entity carrying its organization,
the tools it may call (`permissions.allowedTools`), its reach and
`capabilities.delegation`; the tool is a `Tool` entity carrying the reach its
code needs. The policy permits a call only to a listed tool, and forbids it
when the tool reaches further than the agent may in any of:

| Reach | Least to most |
|---|---|
| `network` | `none`, `restricted` (allowlisted hosts), `unrestricted` |
| `filesystem` | `none`, `restricted` (named paths), `workspace` |
| `secrets` | `none`, `declared` |

A tool that does not declare its reach is treated as reaching everything. A
manifest run without a specification may call the tools its nodes declare,
with no reach.

A manifest built from an intent declares each catalog tool the intent asks
to `execute`, but may call only those a person other than the builder has
granted, for 1 to 365 days (30 by default), with no reach. The grants are
read at every attempt, so a grant that expires stops the next attempt's
calls. A call to a tool whose request nobody has decided yet is not refused:
it pauses the run (`waiting for access to <tool>`), recorded as a
`permission.decided` event with `decision: "ask"`, and the run waits in the
inbox until someone decides the request and resumes it. Each decision is recorded as a `permission.decided` event
naming the deciding policies (`agent-calls-declared-tool`,
`tool-network-beyond-agent`, ...); a refused call goes back to the model as
`tool permission denied: <name>` and does not count against the tool's
circuit breaker. No platform path lets one agent invoke another yet; the
policy's `agent-delegates` rule is what such a path must ask.

Once a tool result the firewall flags as possible prompt injection is in a
node's context, the node is tainted: the policy's
`tool-reach-after-untrusted-content` rule refuses every tool that reaches
the network, files or secrets, however far the agent's permissions reach,
so injected text cannot choose a call that leaves the run. Only tools that
reach nothing stay callable. Taint rides with a node's output into the
nodes downstream of it, survives a resume (it is kept on the node's
checkpoint), and every decision made under it records `tainted: true`.

A tool call whose arguments contain the node's system prompt or one of the
server's own secrets is refused before the tool runs, with reason
`egress:system-prompt` or `egress:canary`. The server's secrets are its
model-provider keys, the Admin API key, the JWT secret, the SCIM, metrics
and audit-replica tokens (`src/security/secret-markers.ts`); values shorter
than 16 characters are skipped. The same secrets are checked where output
would outlive the run: a node output that contains one is withheld and the
node fails, and a knowledge curation whose proposals contain one saves
nothing. Each refusal records a `secret.leaked` evidence event that says
where the secret was found, never the secret itself.

Before a node calls its model it records `context.assembled`: each piece of
its prompt in reading order, with its source (`system-prompt`, `user-input`,
`upstream:<node id>`), how far it is trusted (`authored`, `caller`,
`model-output`, or `untrusted` when the upstream node had read a flagged
tool result), its length and its hash, never its text. A run whose nodes
called a model without this record fails the evidence-completeness check.

Each model call is held to the node's input budget (`limits.inputTokens`;
an agent specification sets it from `resourceBudget.maxInputTokens`). Before
a tool-loop call, Strands projects its input with the provider's token count
(Anthropic's count_tokens endpoint, or an estimate when that is unavailable);
a single-call node estimates its prompt. A call projected over the budget is
not sent: the node fails and a `watchdog.tripped` event of kind
`input-budget` records the projected count and the limit.

`memoryPolicy` gives an agent memory of its earlier runs. `session` memory
is kept per agent version and caller, and a run with no caller has none;
`persistent` memory is shared by every caller of the agent version. Only a
completed run with a complete evidence record is offered to memory: its
output is stored verbatim with its hash and run id, so it stays backed by
the run it came from, and one whose content no longer matches its hash is
never read back. Output containing a server secret is not stored; output of
a run that read a flagged tool result is stored quarantined and never read
back. A run reads the newest five kept memories, oldest first, in a
section labelled as data, and `context.assembled` lists each as a
`memory:<n>` segment. Memories expire after `retentionSeconds` (0 keeps
them), and each write deletes the organization's expired ones. Every write
records a `memory.written` event: kept, quarantined or refused, never the
output.

To see what a set of permissions would allow before giving them to an
agent, open **Permissions** in the app, or `POST /api/permissions/simulate`
with `tools`, `network`, `filesystem` and `secrets`: it returns the decision
the same policy would make on a call to each registered tool, with the rules
that decide it, and runs nothing. The server refuses to start if the policy
file fails Cedar validation against its schema or any rule lacks a unique
`@id`; the policy regression matrix (`test/policy/cases.json`) runs in CI.

The repository keeps a bounded 1,024-entry parsed-value cache, but still reads
and verifies CAS bytes on every request so cache hits cannot hide disk
corruption.
