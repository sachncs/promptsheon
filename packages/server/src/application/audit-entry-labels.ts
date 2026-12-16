import type { Capability, Release, User } from '@promptsheon/shared';

/**
 * Where {@link AuditEntryLabeler} reads the names it puts on audit entries. Each lookup is
 * scoped to one organization, so an entry can only ever be named from its own organization's
 * rows: an id that belongs elsewhere reads as unknown.
 */
export interface AuditLabelSources {
  users: { findByIdInOrg(id: string, organizationId: string): Pick<User, 'name'> | null };
  releases: { findByIdInOrg(id: string, organizationId: string): Pick<Release, 'capabilityId' | 'capabilityVersion' | 'environment'> | null };
  capabilities: { findByIdInOrg(id: string, organizationId: string): Pick<Capability, 'id' | 'name'> | null };
}

/** What an audit entry needs to be named: who acted, and on what. */
export interface LabelableAuditEntry {
  userId: string;
  resourceKind: string;
  resourceId: string;
}

/** The human-readable names of one audit entry, each null when it cannot be resolved. */
export interface AuditEntryLabels {
  /** Display name of the user who acted. */
  actorName: string | null;
  /** What the entry is about, such as `City namer v2 · production` for a release. */
  resourceLabel: string | null;
  /** The capability the resource belongs to, so the console can link to it. */
  capabilityId: string | null;
}

/** The resource half of the labels of an entry whose resource cannot be named. */
const UNNAMED_RESOURCE: Omit<AuditEntryLabels, 'actorName'> = { resourceLabel: null, capabilityId: null };

/** Resource kinds whose id is a user's id. */
const USER_RESOURCE_KINDS: ReadonlySet<string> = new Set(['user', 'org_member']);

/**
 * Names the actors and resources of a page of audit entries, so the audit log reads as
 * "Ada activated City namer v2 · production" rather than a row of ids. Each distinct id is
 * looked up once per call; ids that do not resolve in the organization (deleted rows, system
 * actors) are left unnamed rather than guessed.
 */
export class AuditEntryLabeler {
  constructor(private readonly sources: AuditLabelSources) {}

  /** The labels of `entries`, in the same order, resolved within `organizationId`. */
  labelsFor(organizationId: string, entries: readonly LabelableAuditEntry[]): AuditEntryLabels[] {
    const users = memoize((id: string) => this.sources.users.findByIdInOrg(id, organizationId));
    const releases = memoize((id: string) => this.sources.releases.findByIdInOrg(id, organizationId));
    const capabilities = memoize((id: string) => this.sources.capabilities.findByIdInOrg(id, organizationId));

    const resourceOf = (entry: LabelableAuditEntry): Omit<AuditEntryLabels, 'actorName'> => {
      if (entry.resourceKind === 'release') {
        const release = releases(entry.resourceId);
        if (!release) return UNNAMED_RESOURCE;
        const capabilityName = capabilities(release.capabilityId)?.name ?? 'Release';
        return {
          resourceLabel: `${capabilityName} v${release.capabilityVersion} · ${release.environment}`,
          capabilityId: release.capabilityId,
        };
      }
      if (entry.resourceKind === 'capability') {
        const capability = capabilities(entry.resourceId);
        return capability ? { resourceLabel: capability.name, capabilityId: capability.id } : UNNAMED_RESOURCE;
      }
      if (USER_RESOURCE_KINDS.has(entry.resourceKind)) {
        return { resourceLabel: users(entry.resourceId)?.name ?? null, capabilityId: null };
      }
      return UNNAMED_RESOURCE;
    };

    return entries.map((entry) => ({
      ...resourceOf(entry),
      actorName: users(entry.userId)?.name ?? null,
    }));
  }
}

/** `lookup`, reading each distinct key at most once. */
function memoize<T>(lookup: (key: string) => T): (key: string) => T {
  const cache = new Map<string, { value: T }>();
  return (key) => {
    const hit = cache.get(key);
    if (hit) return hit.value;
    const value = lookup(key);
    cache.set(key, { value });
    return value;
  };
}
