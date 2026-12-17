import type Database from 'better-sqlite3';
import type { CapabilityRepoBinding, RepositoryPathBinding } from '@promptsheon/shared';

interface BindingRow {
  capability_id: string;
  repository_id: string;
  repository_name: string;
  branch: string;
  path: string;
  created_by: string;
  created_at: string;
  last_synced_commit_oid: string | null;
  last_synced_version_id: string | null;
  last_synced_version: number | null;
  last_synced_at: string | null;
}

interface PathBindingRow {
  path: string;
  branch: string;
  capability_id: string;
  capability_name: string;
}

function toBinding(row: BindingRow): CapabilityRepoBinding {
  return {
    capabilityId: row.capability_id,
    repositoryId: row.repository_id,
    repositoryName: row.repository_name,
    branch: row.branch,
    path: row.path,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lastSyncedCommitOid: row.last_synced_commit_oid,
    lastSyncedVersionId: row.last_synced_version_id,
    lastSyncedVersion: row.last_synced_version,
    lastSyncedAt: row.last_synced_at,
  };
}

function toPathBinding(row: PathBindingRow): RepositoryPathBinding {
  return { path: row.path, branch: row.branch, capabilityId: row.capability_id, capabilityName: row.capability_name };
}

/** Why a binding was not created: the capability already has one, or the file already drives another capability. */
export type BindingConflict = 'capability-bound' | 'path-bound';

/**
 * SQLite repository for `capability_repo_bindings`: which repository file
 * drives which capability. Reads name the organization, joining through the
 * repository's workspace or the capability's project, so a binding is never
 * read across organizations. Writes take a capability the caller has already
 * found in its organization.
 */
export class CapabilityBindingRepo {
  constructor(private readonly db: Database.Database) {}

  /** The binding of the organization's capability, or null when it has none. */
  findByCapabilityInOrg(capabilityId: string, organizationId: string): CapabilityRepoBinding | null {
    const row = this.db
      .prepare(
        `SELECT b.*, r.name AS repository_name, v.version AS last_synced_version
           FROM capability_repo_bindings b
           JOIN repositories r ON r.id = b.repository_id
           JOIN workspaces w ON w.id = r.workspace_id
           LEFT JOIN capability_versions v ON v.id = b.last_synced_version_id
          WHERE b.capability_id = ? AND w.org_id = ?`,
      )
      .get(capabilityId, organizationId) as BindingRow | undefined;
    return row ? toBinding(row) : null;
  }

  /** The paths of the organization's repository that drive a capability, on every branch. */
  listForRepositoryInOrg(repositoryId: string, organizationId: string): RepositoryPathBinding[] {
    const rows = this.db
      .prepare(
        `SELECT b.path, b.branch, b.capability_id, c.name AS capability_name
           FROM capability_repo_bindings b
           JOIN capabilities c ON c.id = b.capability_id
           JOIN projects p ON p.id = c.project_id
           JOIN workspaces w ON w.id = p.workspace_id
          WHERE b.repository_id = ? AND w.org_id = ?
          ORDER BY b.branch ASC, b.path ASC`,
      )
      .all(repositoryId, organizationId) as PathBindingRow[];
    return rows.map(toPathBinding);
  }

  /** The paths of one branch of the organization's repository that drive a capability. */
  listForBranchInOrg(repositoryId: string, branch: string, organizationId: string): RepositoryPathBinding[] {
    const rows = this.db
      .prepare(
        `SELECT b.path, b.branch, b.capability_id, c.name AS capability_name
           FROM capability_repo_bindings b
           JOIN capabilities c ON c.id = b.capability_id
           JOIN projects p ON p.id = c.project_id
           JOIN workspaces w ON w.id = p.workspace_id
          WHERE b.repository_id = ? AND b.branch = ? AND w.org_id = ?
          ORDER BY b.path ASC`,
      )
      .all(repositoryId, branch, organizationId) as PathBindingRow[];
    return rows.map(toPathBinding);
  }

  /**
   * Binds the capability to `path` of `branch`, or says which uniqueness rule refused it. The
   * caller has found the capability and the repository in the same organization.
   */
  create(input: { capabilityId: string; repositoryId: string; branch: string; path: string; createdBy: string }): BindingConflict | null {
    try {
      this.db
        .prepare(
          `INSERT INTO capability_repo_bindings (capability_id, repository_id, branch, path, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.capabilityId, input.repositoryId, input.branch, input.path, input.createdBy, new Date().toISOString());
      return null;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return 'capability-bound';
      if (code === 'SQLITE_CONSTRAINT_UNIQUE') return 'path-bound';
      throw err;
    }
  }

  /** Removes the capability's binding; the caller has found the binding in its organization. */
  delete(capabilityId: string): boolean {
    return this.db.prepare('DELETE FROM capability_repo_bindings WHERE capability_id = ?').run(capabilityId).changes > 0;
  }

  /** Records that the capability took its bound file from `commitOid`, as `versionId`. */
  recordSync(capabilityId: string, commitOid: string, versionId: string | null): void {
    this.db
      .prepare(
        `UPDATE capability_repo_bindings
            SET last_synced_commit_oid = ?, last_synced_version_id = ?, last_synced_at = ?
          WHERE capability_id = ?`,
      )
      .run(commitOid, versionId, new Date().toISOString(), capabilityId);
  }
}
