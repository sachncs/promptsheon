import { z } from 'zod';
import { BindCapabilitySchema } from '@promptsheon/shared/validation';

/**
 * The console's reading of capability repository bindings: a capability bound
 * to one file of a repository branch takes its next version from every merge
 * that changes the file, and a merge whose file the capability could not take
 * is refused. Pure, so it runs under `node --test`; the HTTP client is in
 * `capability-binding-api.ts`.
 */

/** A capability's binding as the server returns it. */
export const CapabilityRepoBindingSchema = z.object({
  capabilityId: z.string(),
  repositoryId: z.string(),
  repositoryName: z.string(),
  branch: z.string(),
  path: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  lastSyncedCommitOid: z.string().nullable(),
  lastSyncedVersionId: z.string().nullable(),
  lastSyncedVersion: z.number().int().nullable(),
  lastSyncedAt: z.string().nullable(),
});

/** A capability's binding to a repository file. */
export type CapabilityRepoBinding = z.infer<typeof CapabilityRepoBindingSchema>;

/** A repository path that drives a capability. */
export const RepositoryPathBindingSchema = z.object({
  path: z.string(),
  branch: z.string(),
  capabilityId: z.string(),
  capabilityName: z.string(),
});

/** A repository path that drives a capability, as the repository's file view shows it. */
export type RepositoryPathBinding = z.infer<typeof RepositoryPathBindingSchema>;

/** What a merge request would do to one capability whose bound file it changes, or why it cannot merge. */
export const CapabilitySyncPreviewSchema = z.object({
  changes: z.array(z.object({
    capabilityId: z.string(),
    capabilityName: z.string(),
    path: z.string(),
    outcome: z.enum(['new-version', 'unchanged']),
  })),
  refusals: z.array(z.object({
    capabilityId: z.string(),
    capabilityName: z.string(),
    path: z.string(),
    message: z.string(),
  })),
});

/** What merging a merge request would do to the capabilities bound to files of its target. */
export type CapabilitySyncPreview = z.infer<typeof CapabilitySyncPreviewSchema>;

/** The bind form: the server's own body schema, so the form refuses what the server would. */
export const bindFormSchema = BindCapabilitySchema;

/** Values of the bind form. */
export type BindFormValues = z.infer<typeof bindFormSchema>;

/** Commit oids are shown to this many characters, as elsewhere in the console. */
const SHORT_OID_LENGTH = 12;

/** "Bound to <repo>/<path> on <branch>", the line both pages agree on. */
export function bindingSummary(binding: Pick<CapabilityRepoBinding, 'repositoryName' | 'path' | 'branch'>): string {
  return `Bound to ${binding.repositoryName}/${binding.path} on ${binding.branch}`;
}

/** Which commit the capability last took its bound file from, and as which version. */
export function lastSyncText(binding: Pick<CapabilityRepoBinding, 'lastSyncedCommitOid' | 'lastSyncedVersion'>): string {
  if (!binding.lastSyncedCommitOid) return 'Not synced yet.';
  const commit = binding.lastSyncedCommitOid.slice(0, SHORT_OID_LENGTH);
  return binding.lastSyncedVersion === null
    ? `Last synced from commit ${commit}; that version has since been deleted.`
    : `Last synced from commit ${commit} as v${binding.lastSyncedVersion}.`;
}

/** The capability `path` on `branch` drives, if any. */
export function capabilityDrivenBy(bindings: readonly RepositoryPathBinding[], branch: string, path: string): RepositoryPathBinding | null {
  return bindings.find((binding) => binding.branch === branch && binding.path === path) ?? null;
}

/** "Drives capability <name>", for a bound path in the repository's file view. */
export function drivesText(binding: Pick<RepositoryPathBinding, 'capabilityName'>): string {
  return `Drives capability ${binding.capabilityName}`;
}

/** One sentence per capability a merge request touches: what merging it does, or why it cannot merge. */
export function syncPreviewLines(preview: CapabilitySyncPreview): Array<{ tone: 'info' | 'blocked'; text: string }> {
  return [
    ...preview.refusals.map((refusal) => ({ tone: 'blocked' as const, text: refusal.message })),
    ...preview.changes.map((change) => ({
      tone: 'info' as const,
      text: change.outcome === 'new-version'
        ? `Merging makes a new version of ${change.capabilityName} from ${change.path}.`
        : `${change.path} changes, but ${change.capabilityName}'s newest version already holds this manifest; no version is made.`,
    })),
  ];
}

/** How the bind form explains a refusal the server sent with one of these codes. */
const BIND_ERRORS: Readonly<Record<string, string>> = {
  CAPABILITY_SYNC_FAILED: 'The capability cannot take this file.',
  PATH_NOT_ON_BRANCH: 'That file is not on the branch.',
  BRANCH_HAS_NO_COMMITS: 'That branch has no commits yet.',
  PATH_ALREADY_BOUND: 'That file already drives another capability.',
  CAPABILITY_ALREADY_BOUND: 'This capability is already bound.',
  INVALID_PATH: 'That is not a file path inside the repository.',
};

/**
 * A readable message for a failed bind, from the client's `ApiError` (read
 * structurally): a known code's explanation followed by the server's detail,
 * else the server's message, else `fallback`.
 */
export function bindErrorMessage(error: unknown, fallback: string): string {
  const code = readString(error, 'code');
  const detail = readString(error, 'message');
  const known = code ? BIND_ERRORS[code] : undefined;
  if (known) return detail ? `${known} ${detail}` : known;
  return detail ?? fallback;
}

function readString(value: unknown, key: 'code' | 'message'): string | undefined {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  const field: unknown = (value as Record<typeof key, unknown>)[key];
  return typeof field === 'string' && field.trim() !== '' ? field : undefined;
}
