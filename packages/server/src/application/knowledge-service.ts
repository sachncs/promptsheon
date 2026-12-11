import { scanToolOutput } from '../firewall/tool-output.js';
import {
  checkOntology,
  isStale,
  linkedConceptIds,
  readBundle,
  serializeConcept,
  relationClosure,
  renderBundle,
  trustTier,
  type KnowledgeConcept,
  type KnowledgeConceptInput,
  type KnowledgeStatus,
  type OkfFile,
  type OkfIssue,
  type RelationType,
  type TrustEvent,
  type TrustTier,
} from '@promptsheon/shared';
import type { KnowledgeLogEntry, KnowledgeRepo, StoredConcept } from '../repos/knowledge.js';

/** Raised when a change would leave the ontology unusable (a cycle or an ambiguous term). */
export class KnowledgeOntologyError extends Error {
  constructor(public readonly issues: OkfIssue[]) {
    super(`ontology check failed: ${issues.map((issue) => issue.message).join('; ')}`);
    this.name = 'KnowledgeOntologyError';
  }
}

/** Raised when an imported bundle does not conform to OKF §11. */
export class KnowledgeBundleError extends Error {
  constructor(public readonly issues: OkfIssue[]) {
    super(`bundle is not OKF-conformant: ${issues.filter((issue) => issue.severity === 'error').map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`);
    this.name = 'KnowledgeBundleError';
  }
}

/** A concept refused at ingestion, with the injection rules its text tripped. */
export interface PoisonedConcept {
  conceptId: string;
  rules: string[];
}

/**
 * Raised when knowledge being written carries text aimed at the model that
 * reads it. Knowledge reaches every agent in the organization, so nothing
 * of the write is saved.
 */
export class KnowledgePoisoningError extends Error {
  constructor(public readonly poisoned: PoisonedConcept[]) {
    super(`knowledge refused: ${poisoned.map((entry) => `${entry.conceptId} (${entry.rules.join(', ')})`).join('; ')} looks like instructions aimed at an agent`);
    this.name = 'KnowledgePoisoningError';
  }
}

/** Raised when a concept that must exist does not. */
export class KnowledgeNotFoundError extends Error {
  constructor(public readonly conceptId: string) {
    super(`concept not found: ${conceptId}`);
    this.name = 'KnowledgeNotFoundError';
  }
}

/**
 * Ranking weight per trust tier: an agent should prefer what a person has
 * reviewed, but an unverified concept still beats no context at all.
 */
const TRUST_WEIGHT: Record<TrustTier, number> = {
  'human-reviewed': 1,
  'machine-confirmed': 0.85,
  unverified: 0.7,
};
/** Ranking weight applied to a concept past its stale_after instant. */
const STALE_WEIGHT = 0.5;
/** Full-text candidates fetched per requested result, before trust filtering. */
const SEARCH_OVERFETCH = 4;
/** Longest search result list. */
export const MAX_SEARCH_RESULTS = 20;
/** Most log entries rendered into an exported bundle. */
const EXPORT_LOG_ENTRIES = 500;

/** A concept as an agent or a list view sees it, without the body. */
export interface ConceptSummary {
  id: string;
  type: string;
  title: string;
  description: string;
  status: KnowledgeStatus;
  trustTier: TrustTier;
  stale: boolean;
  revision: number;
}

/** One search hit. */
export interface ConceptSearchHit extends ConceptSummary {
  score: number;
}

/** A relation resolved for reading, with the related concept's title when it exists. */
export interface ResolvedRelation {
  type: RelationType;
  conceptId: string;
  title: string | null;
}

/** A concept with its neighbourhood in the ontology. */
export interface ConceptView extends ConceptSummary {
  body: string;
  aliases: string[];
  tags: string[];
  resource?: string;
  sources: StoredConcept['sources'];
  generated?: StoredConcept['generated'];
  verified: StoredConcept['verified'];
  staleAfter?: string;
  contentHash: string;
  updatedAt: string;
  /** Relations this concept declares. */
  outgoing: ResolvedRelation[];
  /** Relations other concepts declare towards this one. */
  incoming: ResolvedRelation[];
  /** Concepts this one is a kind of, nearest first (is_a closure). */
  broader: ResolvedRelation[];
  /** Concepts linked from the body. */
  linked: ResolvedRelation[];
}

/** One directory level of the knowledge tree, for progressive disclosure. */
export interface KnowledgeDirectory {
  path: string;
  directories: Array<{ path: string; conceptCount: number }>;
  concepts: ConceptSummary[];
}

/** Options for {@link KnowledgeService.search}. */
export interface KnowledgeSearchOptions {
  limit?: number;
  /** Include drafts awaiting review; agents never see them. */
  includeDrafts?: boolean;
  /** Include deprecated concepts. */
  includeDeprecated?: boolean;
}

/** Dependencies of {@link KnowledgeService}. */
export interface KnowledgeServiceDeps {
  repo: KnowledgeRepo;
  now?: () => Date;
}

/**
 * Curates and serves organization knowledge.
 *
 * Policy enforced here, not in callers:
 * - authoring is not review: any content change resets `verified`;
 * - a draft becomes stable only when someone verifies it;
 * - drafts and deprecated concepts are hidden from search by default;
 * - stale and unverified concepts are ranked lower, never hidden;
 * - a change that introduces a new ontology error is rejected.
 */
export class KnowledgeService {
  private readonly repo: KnowledgeRepo;
  private readonly now: () => Date;

  constructor(deps: KnowledgeServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
  }

  /** Every concept of an organization as summaries. */
  list(organizationId: string): ConceptSummary[] {
    return this.repo.list(organizationId).map((concept) => this.summarize(concept));
  }

  /** The newest log entries. */
  log(organizationId: string, limit: number): KnowledgeLogEntry[] {
    return this.repo.log(organizationId, limit);
  }

  /**
   * Create or replace a concept authored by `actor`. The concept keeps its
   * lifecycle status (new concepts are `draft` when `asDraft`, else
   * `stable`) and loses any prior verification, because its content changed.
   */
  author(
    organizationId: string,
    input: KnowledgeConceptInput,
    actor: string,
    options: { expectedRevision?: number; asDraft?: boolean } = {},
  ): StoredConcept {
    const current = this.repo.get(organizationId, input.id);
    const concept: KnowledgeConcept = {
      id: input.id,
      type: input.type,
      title: input.title,
      description: input.description,
      ...(input.resource ? { resource: input.resource } : {}),
      tags: input.tags,
      aliases: input.aliases,
      relations: dedupeRelations(input.relations),
      sources: input.sources,
      generated: { by: actor, at: this.timestamp() },
      verified: [],
      status: current?.status ?? (options.asDraft ? 'draft' : 'stable'),
      ...(input.staleAfter ? { staleAfter: input.staleAfter } : {}),
      body: input.body,
      extensions: current?.extensions ?? {},
    };
    this.assertOntology(organizationId, [concept]);
    screenForPoisoning([concept]);
    return this.repo.save(organizationId, concept, {
      action: current ? 'update' : 'create',
      actor,
      ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
    });
  }

  /**
   * Save machine-proposed concepts as drafts, atomically. Every proposal
   * must be new: a proposer never overwrites knowledge a person may have
   * reviewed. The batch is ontology-checked as a whole, so proposals may
   * relate to each other.
   */
  proposeDrafts(
    organizationId: string,
    proposals: readonly KnowledgeConceptInput[],
    actor: string,
    sources: KnowledgeConcept['sources'],
  ): StoredConcept[] {
    const at = this.timestamp();
    const concepts: KnowledgeConcept[] = proposals.map((input) => ({
      id: input.id,
      type: input.type,
      title: input.title,
      description: input.description,
      ...(input.resource ? { resource: input.resource } : {}),
      tags: input.tags,
      aliases: input.aliases,
      relations: dedupeRelations(input.relations),
      sources: [...sources, ...input.sources],
      generated: { by: actor, at },
      verified: [],
      status: 'draft',
      ...(input.staleAfter ? { staleAfter: input.staleAfter } : {}),
      body: input.body,
      extensions: {},
    }));
    this.assertOntology(organizationId, concepts);
    screenForPoisoning(concepts);
    return this.repo.saveMany(organizationId, concepts.map((concept) => ({ concept, expectedRevision: 0 })), { action: 'create', actor });
  }

  /** IDs and titles of every concept, for a proposer to link against and avoid duplicating. */
  catalog(organizationId: string): Array<{ id: string; title: string; status: KnowledgeStatus }> {
    return this.repo.list(organizationId).map((concept) => ({ id: concept.id, title: concept.title, status: concept.status }));
  }

  /** Ontology errors `proposals` would introduce into the organization's knowledge. */
  ontologyErrorsFor(organizationId: string, proposals: readonly KnowledgeConcept[]): OkfIssue[] {
    try {
      this.assertOntology(organizationId, proposals);
      return [];
    } catch (error) {
      if (error instanceof KnowledgeOntologyError) return error.issues;
      throw error;
    }
  }

  /** Record that `actor` reviewed the concept at `expectedRevision`; a draft becomes stable. */
  verify(organizationId: string, conceptId: string, actor: string, expectedRevision: number): StoredConcept {
    const current = this.require(organizationId, conceptId);
    if (current.status === 'deprecated') throw new Error(`concept ${conceptId} is deprecated and cannot be verified`);
    return this.repo.save(organizationId, {
      ...current,
      verified: [...current.verified, { by: actor, at: this.timestamp() }],
      status: 'stable',
    }, { action: 'verify', actor, expectedRevision });
  }

  /**
   * Deprecate a concept. With `supersededBy`, the replacement gains a
   * `supersedes` relation so readers of the old concept are pointed onwards.
   */
  deprecate(organizationId: string, conceptId: string, actor: string, expectedRevision: number, supersededBy?: string): StoredConcept {
    const current = this.require(organizationId, conceptId);
    const replacement = supersededBy ? this.require(organizationId, supersededBy) : null;
    if (replacement?.id === conceptId) throw new Error('a concept cannot supersede itself');
    const writes: Array<{ concept: KnowledgeConcept; expectedRevision?: number }> = [
      { concept: { ...current, status: 'deprecated' }, expectedRevision },
    ];
    if (replacement && !replacement.relations.some((r) => r.type === 'supersedes' && r.target === conceptId)) {
      writes.push({
        concept: { ...replacement, relations: [...replacement.relations, { type: 'supersedes', target: conceptId }] },
        expectedRevision: replacement.revision,
      });
    }
    this.assertOntology(organizationId, writes.map((write) => write.concept));
    const [saved] = this.repo.saveMany(organizationId, writes, { action: 'deprecate', actor });
    if (!saved) throw new Error(`concept ${conceptId} was not saved`);
    return saved;
  }

  /**
   * Rank concepts for `query`: full-text relevance weighted by trust tier
   * and freshness. Drafts and deprecated concepts are excluded by default.
   */
  search(organizationId: string, query: string, options: KnowledgeSearchOptions = {}): ConceptSearchHit[] {
    const limit = Math.min(Math.max(options.limit ?? 5, 1), MAX_SEARCH_RESULTS);
    const hits: ConceptSearchHit[] = [];
    for (const match of this.repo.search(organizationId, query, limit * SEARCH_OVERFETCH)) {
      const concept = this.repo.get(organizationId, match.conceptId);
      if (!concept) continue;
      if (concept.status === 'draft' && !options.includeDrafts) continue;
      if (concept.status === 'deprecated' && !options.includeDeprecated) continue;
      const summary = this.summarize(concept);
      const weight = TRUST_WEIGHT[summary.trustTier] * (summary.stale ? STALE_WEIGHT : 1);
      hits.push({ ...summary, score: round(match.score * weight) });
    }
    return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }

  /** A concept with its relations resolved in both directions, or null when absent. */
  read(organizationId: string, conceptId: string): ConceptView | null {
    const concepts = this.repo.list(organizationId);
    const byId = new Map(concepts.map((concept) => [concept.id, concept]));
    const concept = byId.get(conceptId);
    if (!concept) return null;
    const resolve = (type: RelationType, id: string): ResolvedRelation => ({ type, conceptId: id, title: byId.get(id)?.title ?? null });
    const incoming: ResolvedRelation[] = [];
    for (const other of concepts) {
      for (const relation of other.relations) {
        if (relation.target === conceptId) incoming.push(resolve(relation.type, other.id));
      }
    }
    return {
      ...this.summarize(concept),
      body: concept.body,
      aliases: concept.aliases,
      tags: concept.tags,
      ...(concept.resource ? { resource: concept.resource } : {}),
      sources: concept.sources,
      ...(concept.generated ? { generated: concept.generated } : {}),
      verified: concept.verified,
      ...(concept.staleAfter ? { staleAfter: concept.staleAfter } : {}),
      contentHash: concept.contentHash,
      updatedAt: concept.updatedAt,
      outgoing: concept.relations.map((relation) => resolve(relation.type, relation.target)),
      incoming,
      broader: relationClosure(concepts, conceptId, 'is_a').map((id) => resolve('is_a', id)),
      linked: linkedConceptIds(concept.body, conceptId).map((id) => ({ type: 'related_to' as const, conceptId: id, title: byId.get(id)?.title ?? null })),
    };
  }

  /**
   * One level of the concept tree under `path` ('' for the root), so an
   * agent can descend instead of loading every concept at once.
   */
  browse(organizationId: string, path: string, options: { includeDrafts?: boolean } = {}): KnowledgeDirectory {
    const prefix = path.replace(/^\/+|\/+$/g, '');
    const scope = prefix ? `${prefix}/` : '';
    const directories = new Map<string, number>();
    const concepts: ConceptSummary[] = [];
    for (const concept of this.repo.list(organizationId)) {
      if (!concept.id.startsWith(scope)) continue;
      if (concept.status === 'deprecated' || (concept.status === 'draft' && !options.includeDrafts)) continue;
      const rest = concept.id.slice(scope.length);
      const slash = rest.indexOf('/');
      if (slash === -1) concepts.push(this.summarize(concept));
      else {
        const child = `${scope}${rest.slice(0, slash)}`;
        directories.set(child, (directories.get(child) ?? 0) + 1);
      }
    }
    return {
      path: prefix,
      directories: [...directories.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([dir, conceptCount]) => ({ path: dir, conceptCount })),
      concepts,
    };
  }

  /** The organization's knowledge as a conformant OKF bundle. */
  exportBundle(organizationId: string): OkfFile[] {
    const log = this.repo.log(organizationId, EXPORT_LOG_ENTRIES).map((entry) => ({
      at: entry.createdAt,
      message: `**${capitalize(entry.action)}** [${entry.conceptId}](/${entry.conceptId}.md) revision ${entry.revision} by ${entry.actor}`,
    }));
    return renderBundle(this.repo.list(organizationId), log);
  }

  /**
   * Import an OKF bundle atomically. The bundle must be conformant and must
   * not introduce ontology errors. A new concept keeps the trust fields its
   * producer recorded. When an existing concept's content changes, reviews
   * carried over from the stored revision vouched for the old content and
   * are dropped, with a warning; reviews the bundle adds are kept. Returns
   * the saved concepts and non-fatal issues.
   */
  importBundle(organizationId: string, files: readonly OkfFile[], actor: string): { saved: StoredConcept[]; issues: OkfIssue[] } {
    const check = readBundle(files);
    if (!check.conformant) throw new KnowledgeBundleError(check.issues);
    const issues = [...check.issues];
    const concepts = check.concepts.map((concept) => {
      const current = this.repo.get(organizationId, concept.id);
      if (!current || reviewedContent(current) === reviewedContent(concept)) return concept;
      const stale = new Set(current.verified.map(reviewKey));
      const verified = concept.verified.filter((review) => !stale.has(reviewKey(review)));
      if (verified.length < concept.verified.length) {
        issues.push({ severity: 'warning', path: `${concept.id}.md`, message: 'content changed since it was reviewed; the earlier review no longer applies' });
      }
      return { ...concept, verified };
    });
    this.assertOntology(organizationId, concepts);
    screenForPoisoning(concepts);
    const saved = this.repo.saveMany(organizationId, concepts.map((concept) => ({ concept })), { action: 'import', actor });
    return { saved, issues };
  }

  /** Ontology problems of the organization's current knowledge. */
  checkOntology(organizationId: string): OkfIssue[] {
    return checkOntology(this.repo.list(organizationId));
  }

  private summarize(concept: StoredConcept): ConceptSummary {
    return {
      id: concept.id,
      type: concept.type,
      title: concept.title,
      description: concept.description,
      status: concept.status,
      trustTier: trustTier(concept.verified),
      stale: isStale(concept.staleAfter, this.now()),
      revision: concept.revision,
    };
  }

  private require(organizationId: string, conceptId: string): StoredConcept {
    const concept = this.repo.get(organizationId, conceptId);
    if (!concept) throw new KnowledgeNotFoundError(conceptId);
    return concept;
  }

  /** Reject `changed` when it adds an ontology error that the current knowledge does not have. */
  private assertOntology(organizationId: string, changed: readonly KnowledgeConcept[]): void {
    const current = this.repo.list(organizationId);
    const replaced = new Set(changed.map((concept) => concept.id));
    const before = new Set(errorKeys(checkOntology(current)));
    const after = checkOntology([...current.filter((concept) => !replaced.has(concept.id)), ...changed]);
    const introduced = after.filter((issue) => issue.severity === 'error' && !before.has(issueKey(issue)));
    if (introduced.length > 0) throw new KnowledgeOntologyError(introduced);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function errorKeys(issues: readonly OkfIssue[]): string[] {
  return issues.filter((issue) => issue.severity === 'error').map(issueKey);
}

function issueKey(issue: OkfIssue): string {
  return `${issue.path}\u0000${issue.message}`;
}

function dedupeRelations(relations: KnowledgeConceptInput['relations']): KnowledgeConceptInput['relations'] {
  const seen = new Set<string>();
  return relations.filter((relation) => {
    const key = `${relation.type}\u0000${relation.target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What a review vouches for: the serialised concept without its review and authorship records. */
function reviewedContent(concept: KnowledgeConcept): string {
  const { generated: _generated, ...content } = concept;
  return serializeConcept({ ...content, verified: [] });
}

function reviewKey(review: TrustEvent): string {
  return `${review.by}@${review.at}`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Refuses concepts whose text looks like instructions aimed at a model: the
 * same rules the executor applies to a tool result, which would mark every
 * read of such a concept untrusted. Screening at ingestion turns a silent
 * poisoning into an error the author sees, before any agent reads it.
 */
function screenForPoisoning(concepts: readonly KnowledgeConcept[]): void {
  const poisoned = concepts.flatMap((concept) => {
    const text = [concept.title, concept.description, ...concept.aliases, ...concept.tags, concept.body].join('\n');
    const { findings } = scanToolOutput(text);
    return findings.length === 0 ? [] : [{ conceptId: concept.id, rules: [...new Set(findings.map((finding) => finding.rule))] }];
  });
  if (poisoned.length > 0) throw new KnowledgePoisoningError(poisoned);
}
