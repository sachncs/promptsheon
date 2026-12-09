# Organization knowledge

Agents answer from facts the organization owns: policies, products, defined
terms, runbooks. Promptsheon stores those facts as a reviewed, linked
knowledge base and lets agents pull what they need while they run, through
tools, instead of pasting documents into prompts.

## Model

Knowledge is stored as Open Knowledge Format (OKF) v0.2 concepts: one
Markdown file per concept with YAML frontmatter. The concept ID is the bundle
path without `.md`, so `policies/refunds` groups with the other policies.
Only `type` is required.

| OKF field | meaning here |
| --- | --- |
| `sources` | provenance: the document, URL or upload hash a concept came from |
| `generated` | who produced the current content: `human:<user>`, `process:<id>` or `<producer>/<version>` |
| `verified` | reviews of the current content; the trust tier derives from them |
| `status` | `draft`, `stable` (default) or `deprecated` |
| `stale_after` | after this time the concept is flagged as possibly out of date |

Two extension keys add a small ontology:

- `aliases`: other names a concept is known by, matched by search.
- `relations`: typed links `is_a`, `part_of`, `governs`, `related_to`,
  `supersedes`. `is_a`, `part_of` and `supersedes` must be acyclic, every
  target must exist, and each term (title or alias) must name exactly one
  concept. A write that would introduce a new ontology error is rejected.

Pure logic lives in `packages/shared/src/knowledge` (`okf.ts` parses,
serialises and checks bundles; `ontology.ts` checks the graph). Storage is
`knowledge_concepts` with an FTS5 index (`packages/server/src/repos/knowledge.ts`);
policy is `KnowledgeService` (`packages/server/src/application/knowledge-service.ts`).

## Trust policy

- **Authoring is not review.** Any change to a concept clears its `verified`
  list. Importing a bundle that changes an existing concept drops the reviews
  carried over from the stored revision and reports a warning; reviews the
  bundle adds are kept as new sign-offs.
- **Drafts are invisible to agents** until an admin verifies them, which also
  makes them `stable`.
- **Members propose, admins publish.** A member's new concept is saved as a
  draft, and a member may only edit drafts. Verifying, deprecating, importing
  and editing a concept agents can read require an organization admin.
- **Writes are optimistic.** Every save may carry the revision it expects;
  a concurrent change returns `409 REVISION_CONFLICT`.
- **Every write is logged** in `knowledge_log` with its actor and action,
  and exported as the bundle's `log.md`.
- **Deprecation points forward.** Deprecating with a replacement adds a
  `supersedes` relation on the replacement in the same transaction.

## Agent tools

Agents use three catalog tools (`packages/server/src/tools/knowledge.ts`):

| tool | returns |
| --- | --- |
| `knowledge.search {query, limit?}` | ranked concept summaries with trust tier and staleness |
| `knowledge.read {id}` | the concept's facts (up to 8,000 characters), sources, relations in both directions, broader concepts, linked concepts, revision and content hash |
| `knowledge.browse {path?}` | the concepts and sub-paths under a path |

Drafts are never returned, and deprecated concepts stay out of search. Search
ranks by BM25F over title, aliases, tags, description and body (weights
10, 8, 4, 3, 1), using the organization's own document frequencies so no
other tenant's knowledge shifts the ranking. It then multiplies by the trust
tier's weight (human-reviewed 1, machine-confirmed 0.85, unverified 0.7) and
halves the score of a stale concept.

The executor journals every tool result, so an execution's evidence records
which concept revision, by content hash, an answer was based on.

## Curation agent

`KnowledgeCuratorAgent` (`packages/server/src/agents/knowledge/curator.ts`)
turns a document of up to 50,000 characters into at most 12 draft concepts.
It uses the same search, read and browse tools to see what the knowledge base
already holds, so it links new concepts to existing ones instead of
duplicating them. Its output is schema-checked: every ID must be new, every
relation target must exist, and the batch must be ontology-clean. The drafts
are saved atomically with the document as their source and
`promptsheon-curator/<model>` as their producer. Nothing it writes reaches
agents until a person verifies it. With the `simulated` provider the curator
splits the document by its headings instead of calling a model.

## Surfaces

- **Console:** `/app/knowledge` lists concepts with lifecycle, trust and
  freshness, shows ontology errors, and has curate, add, verify and deprecate
  actions.
- **HTTP:** `/api/knowledge/*`: concepts, concept, search, browse, log,
  verify, deprecate, curate, and `bundle` (GET exports; POST imports
  atomically, admin only).
- **CLI:** `promptsheon knowledge export <dir>` writes an OKF directory for
  version control and refuses a non-empty directory.
  `promptsheon knowledge import <dir>` sends it back; the server applies every
  concept or none.

## Evidence

`packages/server/evals/cases/knowledge.json` measures whether agents actually
answer from reviewed knowledge, including a no-tools control case. See the
[evaluation guide](../evaluation/README.md).
