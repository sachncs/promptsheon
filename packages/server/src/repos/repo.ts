import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  Repository,
  RepositoryCreateInput,
  RepositoryUpdateInput,
} from '@promptsheon/shared';
import { BaseRepo } from './base.js';

interface RepositoryRow {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string | null;
  default_branch: string;
  visibility: Repository['visibility'];
  min_approvers: number;
  require_signed_releases: number;
  created_at: string;
  updated_at: string;
}

function toRepository(row: RepositoryRow): Repository {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    defaultBranch: row.default_branch,
    visibility: row.visibility,
    minApprovers: row.min_approvers,
    requireSignedReleases: row.require_signed_releases === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** SQLite repository for the `repositories` table, using prepared statements. */
export class RepoRepo extends BaseRepo<Repository> {
  constructor(db: Database.Database) {
    super(db, 'repositories');
  }

  listByWorkspace(workspaceId: string): Repository[] {
    const rows = this.db
      .prepare('SELECT * FROM repositories WHERE workspace_id = ? ORDER BY created_at ASC')
      .all(workspaceId) as RepositoryRow[];
    return rows.map(toRepository);
  }

  findByWorkspaceAndSlug(workspaceId: string, slug: string): Repository | null {
    const row = this.db
      .prepare('SELECT * FROM repositories WHERE workspace_id = ? AND slug = ?')
      .get(workspaceId, slug) as RepositoryRow | undefined;
    return row ? toRepository(row) : null;
  }

  /** Return a repository only when its workspace belongs to the organization. */
  findByIdInOrg(id: string, organizationId: string): Repository | null {
    const row = this.db
      .prepare(
        `SELECT r.*
           FROM repositories r
           JOIN workspaces w ON w.id = r.workspace_id
          WHERE r.id = ? AND w.org_id = ?`,
      )
      .get(id, organizationId) as RepositoryRow | undefined;
    return row ? toRepository(row) : null;
  }

  /** Return whether a workspace belongs to the organization. */
  workspaceBelongsToOrg(workspaceId: string, organizationId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS present FROM workspaces WHERE id = ? AND org_id = ?')
      .get(workspaceId, organizationId) as { present: number } | undefined;
    return row !== undefined;
  }

  create(input: RepositoryCreateInput): Repository {
    const id = randomUUID();
    const now = new Date().toISOString();
    const slug = input.slug ?? slugify(input.name);
    try {
      this.db
        .prepare(
          `INSERT INTO repositories (
              id, workspace_id, name, slug, description,
              default_branch, visibility, min_approvers, require_signed_releases,
              created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.workspaceId,
          input.name,
          slug,
          input.description ?? null,
          input.defaultBranch ?? 'main',
          input.visibility ?? 'private',
          input.minApprovers ?? 1,
          input.requireSignedReleases ? 1 : 0,
          now,
          now,
        );
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new RepositoryExistsError(input.workspaceId, slug);
      }
      throw err;
    }
    return this.findById(id)!;
  }

  update(id: string, patch: RepositoryUpdateInput): Repository | null {
    const existing = this.findById(id);
    if (!existing) return null;
    const next = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.defaultBranch !== undefined ? { defaultBranch: patch.defaultBranch } : {}),
      ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
      ...(patch.minApprovers !== undefined ? { minApprovers: patch.minApprovers } : {}),
      ...(patch.requireSignedReleases !== undefined ? { requireSignedReleases: patch.requireSignedReleases } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE repositories SET
            name = ?, description = ?, default_branch = ?,
            visibility = ?, min_approvers = ?, require_signed_releases = ?,
            updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.description,
        next.defaultBranch,
        next.visibility,
        next.minApprovers,
        next.requireSignedReleases ? 1 : 0,
        next.updatedAt,
        id,
      );
    return this.findById(id);
  }

  /** Backed by BaseRepo.findById. */
  override findById(id: string): Repository | null {
    const row = this.db
      .prepare('SELECT * FROM repositories WHERE id = ?')
      .get(id) as RepositoryRow | undefined;
    return row ? toRepository(row) : null;
  }
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60);
}

/** Raised when creating a repository whose name already exists in the workspace. */
export class RepositoryExistsError extends Error {
  constructor(workspaceId: string, slug: string) {
    super(`repository already exists: ${workspaceId}/${slug}`);
    this.name = 'RepositoryExistsError';
  }
}
