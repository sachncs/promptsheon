import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

/**
 * Open Knowledge Format (OKF) v0.2 document model.
 *
 * A bundle is a tree of markdown files with YAML frontmatter; a concept's
 * identity is its bundle-relative path without `.md`. Only `type` is
 * required. Trust (`generated`, `verified`), lifecycle (`status`) and
 * freshness (`stale_after`) are optional families a consumer derives trust
 * tiers and staleness from. Unknown keys are preserved, never rejected.
 *
 * Two extension keys carry the ontology this product layers on top of OKF,
 * whose own links are untyped: `aliases` (alternative names that resolve to
 * the concept) and `relations` (typed edges to other concepts).
 */

/** OKF specification version this module reads and writes. */
export const OKF_VERSION = '0.2';

/** Lifecycle states of a concept (OKF §5.4); absent means `stable`. */
export const KNOWLEDGE_STATUSES = ['draft', 'stable', 'deprecated'] as const;
/** Lifecycle state of a concept. */
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

/** Trust tiers a consumer derives from `verified` events (OKF §5.3). */
export type TrustTier = 'unverified' | 'machine-confirmed' | 'human-reviewed';

/**
 * Typed relations of the ontology. Hierarchical relations must stay acyclic
 * so closure queries terminate and "is a kind of" never loops.
 */
export const RELATION_TYPES = ['is_a', 'part_of', 'governs', 'related_to', 'supersedes'] as const;
/** One typed relation kind. */
export type RelationType = (typeof RELATION_TYPES)[number];
/** Relation kinds whose graph must be acyclic. */
export const ACYCLIC_RELATIONS: ReadonlySet<RelationType> = new Set<RelationType>(['is_a', 'part_of', 'supersedes']);

/** Longest concept ID accepted, in characters. */
export const MAX_CONCEPT_ID_LENGTH = 200;
const CONCEPT_ID_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
/** Actors: `<producer>/<version>`, `human:<id>` or `process:<id>` (OKF §7). */
const ACTOR_PATTERN = /^(?:human:|process:)\S+$|^[^\s/]+\/\S+$/;
/** OKF timestamps must carry an explicit UTC offset. */
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Who produced or verified a document and when. */
export interface TrustEvent {
  by: string;
  at?: string;
}

/** Provenance entry (OKF §5.1). */
export interface KnowledgeSource {
  resource: string;
  id?: string;
  title?: string;
  author?: string;
  lastModified?: string;
}

/** Typed edge from one concept to another, by concept ID. */
export interface KnowledgeRelation {
  type: RelationType;
  target: string;
}

/** One OKF concept in memory. */
export interface KnowledgeConcept {
  id: string;
  type: string;
  title: string;
  description: string;
  resource?: string;
  tags: string[];
  aliases: string[];
  relations: KnowledgeRelation[];
  sources: KnowledgeSource[];
  generated?: TrustEvent;
  verified: TrustEvent[];
  status: KnowledgeStatus;
  staleAfter?: string;
  body: string;
  /** Frontmatter keys this module does not model, kept verbatim. */
  extensions: Record<string, unknown>;
}

/** A problem found while reading OKF content. Errors break conformance. */
export interface OkfIssue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

/** A file of a bundle: bundle-relative path and UTF-8 content. */
export interface OkfFile {
  path: string;
  content: string;
}

/** Result of reading one concept file. */
export type ConceptParseResult =
  | { ok: true; concept: KnowledgeConcept; issues: OkfIssue[] }
  | { ok: false; issues: OkfIssue[] };

const ActorSchema = z.string().regex(ACTOR_PATTERN, 'actor must be <producer>/<version>, human:<id> or process:<id>');
const TimestampSchema = z.string().regex(TIMESTAMP_PATTERN, 'timestamp must be ISO 8601 with an explicit UTC offset');
const TrustEventSchema = z.object({ by: ActorSchema, at: TimestampSchema.optional() });
const SourceSchema = z.object({
  resource: z.string().min(1),
  id: z.string().min(1).optional(),
  title: z.string().optional(),
  author: z.string().optional(),
  last_modified: TimestampSchema.optional(),
});
const RelationSchema = z.object({ type: z.enum(RELATION_TYPES), target: z.string().min(1) });

/** Frontmatter keys this module reads; every other key is an extension. */
const MODELLED_KEYS = new Set([
  'type', 'title', 'description', 'resource', 'tags', 'aliases', 'relations',
  'sources', 'generated', 'verified', 'status', 'stale_after', 'timestamp',
]);

/** Return whether `value` is an OKF actor string (OKF §7). */
export function isValidActor(value: string): boolean {
  return ACTOR_PATTERN.test(value);
}

/**
 * Return whether `id` is a valid concept ID: lowercase path segments of
 * letters, digits, `.`, `_` and `-`, joined by `/`, not naming a reserved file.
 */
export function isValidConceptId(id: string): boolean {
  if (id.length === 0 || id.length > MAX_CONCEPT_ID_LENGTH) return false;
  const segments = id.split('/');
  if (!segments.every((segment) => CONCEPT_ID_SEGMENT.test(segment))) return false;
  const last = segments[segments.length - 1];
  return last !== 'index' && last !== 'log';
}

/**
 * Normalise a link or path to a concept ID: resolves `.`/`..` against the
 * linking concept, strips a leading `/` and the `.md` suffix. Returns null
 * for URLs, paths that leave the bundle and invalid IDs.
 */
export function conceptIdFromPath(path: string, fromConceptId?: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  const withoutAnchor = path.split('#')[0] ?? '';
  const base = withoutAnchor.startsWith('/') || !fromConceptId ? [] : fromConceptId.split('/').slice(0, -1);
  const resolved: string[] = [];
  for (const part of [...base, ...withoutAnchor.split('/')]) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  const id = resolved.join('/').replace(/\.md$/, '');
  return isValidConceptId(id) ? id : null;
}

/** Derive the trust tier from `verified` events (OKF §5.3). */
export function trustTier(verified: readonly TrustEvent[]): TrustTier {
  if (verified.length === 0) return 'unverified';
  return verified.some((event) => event.by.startsWith('human:')) ? 'human-reviewed' : 'machine-confirmed';
}

/** A concept is stale once `now` reaches its `stale_after` instant (OKF §5.5). */
export function isStale(staleAfter: string | undefined, now: Date): boolean {
  if (!staleAfter) return false;
  const limit = Date.parse(staleAfter);
  return Number.isFinite(limit) && now.getTime() >= limit;
}

/** Split a markdown file into its YAML frontmatter text and body, or null when it has none. */
function splitFrontmatter(content: string): { yaml: string; body: string } | null {
  const text = content.replace(/^﻿/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  return { yaml: match[1] ?? '', body: text.slice(match[0].length) };
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === 'string') ? value.map((item: string) => item.trim()).filter(Boolean) : null;
}

/** YAML parses unquoted ISO instants as Date; OKF treats them as strings. */
function timestampText(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

function normaliseTrustEvent(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const event = value as Record<string, unknown>;
  return { ...event, at: timestampText(event.at) };
}

/**
 * Read one concept file. Missing frontmatter or `type` is an error (OKF §11);
 * a malformed optional field is a warning and the field is dropped, so a
 * consumer never stores trust data it could not read.
 */
export function parseConceptFile(path: string, content: string): ConceptParseResult {
  const issues: OkfIssue[] = [];
  const id = conceptIdFromPath(`/${path.replace(/^\/+/, '')}`);
  if (!id) return { ok: false, issues: [{ severity: 'error', path, message: 'path is not a valid concept ID' }] };

  const split = splitFrontmatter(content);
  if (!split) return { ok: false, issues: [{ severity: 'error', path, message: 'missing YAML frontmatter' }] };
  let data: unknown;
  try {
    data = parseYaml(split.yaml);
  } catch (error) {
    return { ok: false, issues: [{ severity: 'error', path, message: `frontmatter is not valid YAML: ${(error as Error).message}` }] };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, issues: [{ severity: 'error', path, message: 'frontmatter must be a mapping' }] };
  }
  const fm = data as Record<string, unknown>;
  const type = typeof fm.type === 'string' ? fm.type.trim() : '';
  if (!type) return { ok: false, issues: [{ severity: 'error', path, message: 'frontmatter requires a non-empty type' }] };

  const warn = (message: string): void => {
    issues.push({ severity: 'warning', path, message });
  };
  const optionalString = (key: string): string | undefined => {
    const value = fm[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string') return value.trim();
    warn(`${key} must be a string; ignored`);
    return undefined;
  };
  const list = (key: string): string[] => {
    if (fm[key] === undefined || fm[key] === null) return [];
    const values = stringList(fm[key]);
    if (values) return values;
    warn(`${key} must be a list of strings; ignored`);
    return [];
  };

  const sources: KnowledgeSource[] = [];
  if (fm.sources !== undefined && fm.sources !== null) {
    if (!Array.isArray(fm.sources)) warn('sources must be a list; ignored');
    else {
      fm.sources.forEach((entry: unknown, index) => {
        const raw = entry && typeof entry === 'object' ? { ...(entry as Record<string, unknown>), last_modified: timestampText((entry as Record<string, unknown>).last_modified) } : entry;
        const parsed = SourceSchema.safeParse(raw);
        if (!parsed.success) {
          warn(`sources[${index}] is malformed; ignored`);
          return;
        }
        sources.push(toSource(parsed.data));
      });
    }
  }

  const relations: KnowledgeRelation[] = [];
  if (fm.relations !== undefined && fm.relations !== null) {
    if (!Array.isArray(fm.relations)) warn('relations must be a list; ignored');
    else {
      fm.relations.forEach((entry: unknown, index) => {
        const parsed = RelationSchema.safeParse(entry);
        const target = parsed.success ? conceptIdFromPath(parsed.data.target, id) : null;
        if (!parsed.success || !target) {
          warn(`relations[${index}] needs a type (${RELATION_TYPES.join(', ')}) and a concept target; ignored`);
          return;
        }
        relations.push({ type: parsed.data.type, target });
      });
    }
  }

  let generated: TrustEvent | undefined;
  if (fm.generated !== undefined && fm.generated !== null) {
    const parsed = TrustEventSchema.safeParse(normaliseTrustEvent(fm.generated));
    if (parsed.success) generated = toTrustEvent(parsed.data);
    else warn('generated must be { by, at? } with a valid actor; ignored');
  } else {
    // OKF v0.1 recorded the change time as `timestamp`; §13.1 allows the fallback.
    const legacy = timestampText(fm.timestamp);
    if (typeof legacy === 'string' && TIMESTAMP_PATTERN.test(legacy)) generated = { by: 'process:okf-v0.1-import', at: legacy };
  }

  const verified: TrustEvent[] = [];
  if (fm.verified !== undefined && fm.verified !== null) {
    // A bare mapping is a one-element list (OKF §11).
    const events: unknown[] = Array.isArray(fm.verified) ? fm.verified : [fm.verified];
    events.forEach((event, index) => {
      const parsed = TrustEventSchema.safeParse(normaliseTrustEvent(event));
      if (parsed.success) verified.push(toTrustEvent(parsed.data));
      else warn(`verified[${index}] must be { by, at? } with a valid actor; ignored`);
    });
  }

  let status: KnowledgeStatus = 'stable';
  if (fm.status !== undefined && fm.status !== null) {
    if ((KNOWLEDGE_STATUSES as readonly unknown[]).includes(fm.status)) status = fm.status as KnowledgeStatus;
    else warn(`status must be one of ${KNOWLEDGE_STATUSES.join(', ')}; treated as stable`);
  }

  let staleAfter: string | undefined;
  if (fm.stale_after !== undefined && fm.stale_after !== null) {
    const value = timestampText(fm.stale_after);
    if (typeof value === 'string' && TIMESTAMP_PATTERN.test(value)) staleAfter = value;
    else warn('stale_after must be an ISO 8601 instant with a UTC offset; ignored');
  }

  const extensions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (!MODELLED_KEYS.has(key)) extensions[key] = value;
  }

  const resource = optionalString('resource');
  const concept: KnowledgeConcept = {
    id,
    type,
    title: optionalString('title') || titleFromId(id),
    description: optionalString('description') ?? '',
    ...(resource ? { resource } : {}),
    tags: list('tags'),
    aliases: list('aliases'),
    relations,
    sources,
    ...(generated ? { generated } : {}),
    verified,
    status,
    ...(staleAfter ? { staleAfter } : {}),
    body: split.body.trim(),
    extensions,
  };
  return { ok: true, concept, issues };
}

function toTrustEvent(event: { by: string; at?: string | undefined }): TrustEvent {
  return event.at ? { by: event.by, at: event.at } : { by: event.by };
}

function toSource(source: z.output<typeof SourceSchema>): KnowledgeSource {
  return {
    resource: source.resource,
    ...(source.id ? { id: source.id } : {}),
    ...(source.title ? { title: source.title } : {}),
    ...(source.author ? { author: source.author } : {}),
    ...(source.last_modified ? { lastModified: source.last_modified } : {}),
  };
}

/** Title derived from a concept ID when the frontmatter has none (OKF §4.2). */
export function titleFromId(id: string): string {
  const last = id.split('/').pop() ?? id;
  const words = last.replace(/[-_.]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Serialise a concept to an OKF file. Keys are written in a fixed order and
 * empty optional families are omitted, so identical concepts produce
 * identical bytes.
 */
export function serializeConcept(concept: KnowledgeConcept): string {
  const fm: Record<string, unknown> = { type: concept.type, title: concept.title };
  if (concept.description) fm.description = concept.description;
  if (concept.resource) fm.resource = concept.resource;
  if (concept.tags.length > 0) fm.tags = concept.tags;
  if (concept.aliases.length > 0) fm.aliases = concept.aliases;
  if (concept.relations.length > 0) {
    fm.relations = concept.relations.map((relation) => ({ type: relation.type, target: `/${relation.target}.md` }));
  }
  if (concept.sources.length > 0) {
    fm.sources = concept.sources.map(({ lastModified, ...rest }) => ({
      ...rest,
      ...(lastModified ? { last_modified: lastModified } : {}),
    }));
  }
  if (concept.generated) fm.generated = concept.generated;
  if (concept.verified.length > 0) fm.verified = concept.verified;
  if (concept.status !== 'stable') fm.status = concept.status;
  if (concept.staleAfter) fm.stale_after = concept.staleAfter;
  for (const key of Object.keys(concept.extensions).sort()) {
    if (!MODELLED_KEYS.has(key)) fm[key] = concept.extensions[key];
  }
  const yaml = stringifyYaml(fm, { lineWidth: 0 }).trimEnd();
  const body = concept.body.trim();
  return `---\n${yaml}\n---\n${body ? `\n${body}\n` : ''}`;
}

/** One `log.md` entry. */
export interface OkfLogEntry {
  /** ISO 8601 instant of the change. */
  at: string;
  /** Prose describing the change; may start with a bold kind such as `**Update**`. */
  message: string;
}

/**
 * Render a bundle from concepts: one file per concept, an `index.md` per
 * directory listing its concepts and subdirectories, and an optional root
 * `log.md` grouped by day, newest first (OKF §8, §9).
 */
export function renderBundle(concepts: readonly KnowledgeConcept[], log: readonly OkfLogEntry[] = []): OkfFile[] {
  const files: OkfFile[] = [];
  const directories = new Map<string, { concepts: KnowledgeConcept[]; children: Set<string> }>();
  const directory = (path: string) => {
    let entry = directories.get(path);
    if (!entry) {
      entry = { concepts: [], children: new Set() };
      directories.set(path, entry);
    }
    return entry;
  };
  directory('');
  for (const concept of [...concepts].sort((a, b) => a.id.localeCompare(b.id))) {
    files.push({ path: `${concept.id}.md`, content: serializeConcept(concept) });
    const segments = concept.id.split('/');
    for (let depth = 0; depth < segments.length - 1; depth += 1) {
      const child = segments.slice(0, depth + 1).join('/');
      directory(segments.slice(0, depth).join('/')).children.add(child);
      directory(child);
    }
    directory(segments.slice(0, -1).join('/')).concepts.push(concept);
  }

  for (const [path, entry] of directories) {
    const lines: string[] = [];
    if (path === '') lines.push('---', `okf_version: "${OKF_VERSION}"`, '---', '');
    lines.push(`# ${path === '' ? 'Knowledge' : titleFromId(path)}`, '');
    for (const concept of entry.concepts) {
      const name = concept.id.split('/').pop() ?? concept.id;
      lines.push(`* [${escapeLinkText(concept.title)}](${name}.md)${concept.description ? ` - ${concept.description}` : ''}`);
    }
    for (const child of [...entry.children].sort()) {
      const name = child.split('/').pop() ?? child;
      lines.push(`* [${escapeLinkText(titleFromId(child))}](${name}/index.md) - directory`);
    }
    files.push({ path: path === '' ? 'index.md' : `${path}/index.md`, content: `${lines.join('\n')}\n` });
  }

  if (log.length > 0) {
    const byDay = new Map<string, string[]>();
    for (const entry of [...log].sort((a, b) => b.at.localeCompare(a.at))) {
      const day = entry.at.slice(0, 10);
      byDay.set(day, [...(byDay.get(day) ?? []), entry.message.replace(/\s+/g, ' ').trim()]);
    }
    const lines = ['# Directory Update Log', ''];
    for (const [day, messages] of byDay) lines.push(`## ${day}`, '', ...messages.map((message) => `* ${message}`), '');
    files.push({ path: 'log.md', content: `${lines.join('\n').trimEnd()}\n` });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function escapeLinkText(text: string): string {
  return text.replace(/[[\]]/g, (char) => `\\${char}`);
}

/** Outcome of reading a bundle and checking it against OKF §11. */
export interface BundleCheck {
  conformant: boolean;
  concepts: KnowledgeConcept[];
  issues: OkfIssue[];
}

/**
 * Read and check a whole bundle. Conformance follows OKF §11: every concept
 * file has parseable frontmatter with a non-empty `type`, and every
 * `index.md` and `log.md` follows §8 and §9. Broken links, unknown types and
 * extra keys never break conformance. Files that are not markdown are skipped.
 */
export function readBundle(files: readonly OkfFile[]): BundleCheck {
  const issues: OkfIssue[] = [];
  const concepts: KnowledgeConcept[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const path = file.path.replace(/^\/+/, '');
    if (!path.endsWith('.md')) continue;
    const name = path.split('/').pop() ?? path;
    if (name === 'index.md') {
      issues.push(...checkIndexFile(path, file.content));
      continue;
    }
    if (name === 'log.md') {
      issues.push(...checkLogFile(path, file.content));
      continue;
    }
    const result = parseConceptFile(path, file.content);
    issues.push(...result.issues);
    if (!result.ok) continue;
    if (seen.has(result.concept.id)) {
      issues.push({ severity: 'error', path, message: `duplicate concept ID ${result.concept.id}` });
      continue;
    }
    seen.add(result.concept.id);
    concepts.push(result.concept);
  }
  return { conformant: !issues.some((issue) => issue.severity === 'error'), concepts, issues };
}

function checkIndexFile(path: string, content: string): OkfIssue[] {
  const split = splitFrontmatter(content);
  if (!split) return [];
  if (path !== 'index.md') return [{ severity: 'error', path, message: 'only the root index.md may carry frontmatter' }];
  try {
    const data = parseYaml(split.yaml) as unknown;
    const keys = data && typeof data === 'object' ? Object.keys(data) : [];
    if (keys.some((key) => key !== 'okf_version')) {
      return [{ severity: 'error', path, message: 'root index.md frontmatter may only carry okf_version' }];
    }
  } catch {
    return [{ severity: 'error', path, message: 'root index.md frontmatter is not valid YAML' }];
  }
  return [];
}

function checkLogFile(path: string, content: string): OkfIssue[] {
  const issues: OkfIssue[] = [];
  for (const line of content.split(/\r?\n/)) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading && !/^\d{4}-\d{2}-\d{2}$/.test((heading[1] ?? '').trim())) {
      issues.push({ severity: 'error', path, message: `log date heading must be YYYY-MM-DD: ${line.trim()}` });
    }
  }
  return issues;
}

/** Concept IDs referenced by markdown links in a body, resolved against the linking concept. */
export function linkedConceptIds(body: string, fromConceptId: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const id = conceptIdFromPath(match[1] ?? '', fromConceptId);
    if (id && id !== fromConceptId) ids.add(id);
  }
  return [...ids];
}
