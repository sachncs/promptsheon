/**
 * How the audit log reads to a person: actions in words, the resource and actor by name where
 * the server could resolve them (falling back to short ids), and a link to the page of what
 * each entry records.
 */

import type { AuditEntry } from './api.ts';

/** The actor id the server files automated and system actions under. */
const SYSTEM_ACTOR_ID = 'api';

/** Characters of an id shown when no name is known. */
const SHORT_ID_LENGTH = 8;

/** The page of a resource kind whose pages are addressed by the entry's resource id. */
const RESOURCE_PAGES: Readonly<Record<string, (id: string) => string>> = {
  release: (id) => `/app/releases/${encodeURIComponent(id)}`,
  capability: (id) => `/app/capabilities/${encodeURIComponent(id)}`,
  execution: (id) => `/app/executions/${encodeURIComponent(id)}`,
  trace: (id) => `/app/traces/${encodeURIComponent(id)}`,
  repository: (id) => `/app/repos/${encodeURIComponent(id)}`,
};

/** The list page of a resource kind that has no page of its own per resource. */
const RESOURCE_LIST_PAGES: Readonly<Record<string, string>> = {
  user: '/app/users',
  org_member: '/app/users',
  api_key: '/app/api-keys',
  webhook: '/app/webhooks',
  incoming_webhook: '/app/webhooks',
  feature_flag: '/app/feature-flags',
  vault_secret: '/app/vault',
  vault_key: '/app/vault',
  team: '/app/admin/teams',
  team_member: '/app/admin/teams',
  sso_config: '/app/admin/teams',
  'execution-job': '/app/operations',
  'red-team-finding': '/app/red-team',
};

function shortId(id: string): string {
  return id.length > SHORT_ID_LENGTH ? `${id.slice(0, SHORT_ID_LENGTH)}…` : id;
}

/**
 * Actions whose code does not read well word by word: votes name their decision, and a release's
 * transitions say what happened to it.
 */
const ACTION_LABELS: Readonly<Record<string, string>> = {
  'release.vote.approve': 'Voted to approve',
  'release.vote.reject': 'Voted to reject',
  'release.create': 'Release created',
  'release.review': 'Sent to review',
  'release.active': 'Release activated',
  'release.rollback': 'Release rolled back',
  'release.auto_rollback': 'Release rolled back automatically',
  'release.sign': 'Release signed',
  'capability.repo_bind': 'Bound to a repository file',
  'capability.repo_unbind': 'Unbound from its repository file',
  'capability.repo_sync': 'Version made from a merged file',
};

/** An action code in words: `release.rolled_back` reads "Release rolled back", `release.vote.approve` "Voted to approve". */
export function auditActionLabel(action: string): string {
  const known = ACTION_LABELS[action];
  if (known) return known;
  const words = action.replace(/[._-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : action;
}

/** What the entry is about: its name when the server resolved one, else its kind and a short id. */
export function auditResourceLabel(entry: Pick<AuditEntry, 'resourceKind' | 'resourceId' | 'resourceLabel'>): string {
  if (entry.resourceLabel) return entry.resourceLabel;
  return entry.resourceId ? `${entry.resourceKind} ${shortId(entry.resourceId)}` : entry.resourceKind;
}

/** Who acted: their name when the server resolved it, "System" for automation, else a short id. */
export function auditActorLabel(entry: Pick<AuditEntry, 'userId' | 'actorName'>): string {
  if (entry.actorName) return entry.actorName;
  return entry.userId === SYSTEM_ACTOR_ID ? 'System' : shortId(entry.userId);
}

/** The page of what the entry records, or null when the console has none for its kind. */
export function auditResourceHref(entry: Pick<AuditEntry, 'resourceKind' | 'resourceId'>): string | null {
  const page = RESOURCE_PAGES[entry.resourceKind];
  if (page && entry.resourceId) return page(entry.resourceId);
  return RESOURCE_LIST_PAGES[entry.resourceKind] ?? null;
}

/** The page of the capability the entry's resource belongs to, when it belongs to one. */
export function auditCapabilityHref(entry: Pick<AuditEntry, 'capabilityId' | 'resourceKind'>): string | null {
  // A capability entry's own link already is the capability's page.
  if (!entry.capabilityId || entry.resourceKind === 'capability') return null;
  return `/app/capabilities/${encodeURIComponent(entry.capabilityId)}`;
}

/**
 * The reason or comment an entry's details record (a rollback's reason, a vote's comment), or
 * null when there is none. Details are served to admins only, so other members see null.
 */
export function auditEntryNote(details: string): string | null {
  if (!details) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(details);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  for (const key of ['reason', 'comment'] as const) {
    const value: unknown = (parsed as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}
