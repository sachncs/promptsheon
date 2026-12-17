import type Database from 'better-sqlite3';
import type { RepoCommit } from '@promptsheon/shared';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { SQL_NOW } from './sql-time.js';

/** A file in a repository tree: path, blob id and size. */
export interface RepoEntry {
  path: string;
  blobOid: string;
  size: number;
}

/**
 * Content-addressed identifiers for the repo store. The blob oid is
 * `sha256(content)`; the tree oid is `sha256(canonicalJson(entries))`.
 */
function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function canonicalJson(input: Record<string, string>): string {
  const sorted = Object.keys(input)
    .sort()
    .reduce<Record<string, string>>((acc, k) => {
      acc[k] = input[k];
      return acc;
    }, {});
  return JSON.stringify(sorted);
}

function treeOid(entries: Record<string, string>): string {
  return sha256(canonicalJson(entries));
}

/** A tree's files: each path mapped to its blob oid. */
export type TreeEntries = Record<string, string>;

/** The oid of the tree with no files; no rows record it. */
export const EMPTY_TREE_OID = treeOid({});

interface BlobRow {
  oid: string;
  size: number;
  content: Buffer;
}

/**
 * RepoStore — file-backed content store scoped to (repository, ref).
 *
 * - putFile(repoId, ref, path, content) — stage a file
 * - getFile / readContent               — read the staged content
 * - list                                — enumerate the current tree
 * - pinTree                            — compute, pin and record the tree a commit takes
 * - committedTree                      — the files of a committed tree
 * - readBlob                           — a blob's size and (bounded) bytes
 * - checkoutTree                       — replace a ref's files with a committed tree
 *
 * Trees are content-addressed: same set of (path, blob_oid) pairs
 * always yields the same tree oid.
 */
export class RepoStore {
  constructor(private db: Database.Database) {}

  putFile(repositoryId: string, ref: string, path: string, content: Buffer | string): RepoEntry {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
    const oid = sha256(buf);
    // The blob and the tree entry naming it commit together: no stray blob from a refused write.
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO repo_blobs (oid, size, content) VALUES (?, ?, ?)
           ON CONFLICT(oid) DO NOTHING`,
        )
        .run(oid, buf.byteLength, buf);

      this.db
        .prepare(
          `INSERT INTO repo_trees (repository_id, ref, path, blob_oid, updated_at)
           VALUES (?, ?, ?, ?, ${SQL_NOW})
           ON CONFLICT (repository_id, ref, path) DO UPDATE SET
             blob_oid = excluded.blob_oid,
             updated_at = ${SQL_NOW}`,
        )
        .run(repositoryId, ref, path, oid);
    }).immediate();

    return { path, blobOid: oid, size: buf.byteLength };
  }

  getFile(repositoryId: string, ref: string, path: string): RepoEntry | null {
    const row = this.db
      .prepare(
        `SELECT rt.blob_oid, rb.size FROM repo_trees rt
         LEFT JOIN repo_blobs rb ON rb.oid = rt.blob_oid
         WHERE rt.repository_id = ? AND rt.ref = ? AND rt.path = ?`,
      )
      .get(repositoryId, ref, path) as { blob_oid: string; size: number | null } | undefined;
    if (!row) return null;
    return { path, blobOid: row.blob_oid, size: row.size ?? 0 };
  }

  readContent(repositoryId: string, ref: string, path: string): Buffer | null {
    const meta = this.getFile(repositoryId, ref, path);
    if (!meta) return null;
    const row = this.db
      .prepare('SELECT content FROM repo_blobs WHERE oid = ?')
      .get(meta.blobOid) as BlobRow | undefined;
    return row ? row.content : null;
  }

  /**
   * A blob's size, and its bytes when it is at most `maxBytes` long, so a caller bounding its work
   * never loads a larger one. Null when no blob has `oid`. Blobs are content-addressed and shared,
   * so callers take `oid` from a tree they have already scoped to an organization's repository.
   */
  readBlob(oid: string, maxBytes: number): { size: number; content: Buffer | null } | null {
    const row = this.db
      .prepare('SELECT size, CASE WHEN size <= ? THEN content END AS content FROM repo_blobs WHERE oid = ?')
      .get(maxBytes, oid) as { size: number; content: Buffer | null } | undefined;
    return row ? { size: row.size, content: row.content } : null;
  }

  list(repositoryId: string, ref: string): RepoEntry[] {
    const rows = this.db
      .prepare(
        `SELECT rt.path, rt.blob_oid, rb.size
         FROM repo_trees rt
         LEFT JOIN repo_blobs rb ON rb.oid = rt.blob_oid
         WHERE rt.repository_id = ? AND rt.ref = ?
         ORDER BY rt.path ASC`,
      )
      .all(repositoryId, ref) as Array<{ path: string; blob_oid: string; size: number | null }>;
    return rows.map((r) => ({ path: r.path, blobOid: r.blob_oid, size: r.size ?? 0 }));
  }

  deleteFile(repositoryId: string, ref: string, path: string): boolean {
    const res = this.db
      .prepare('DELETE FROM repo_trees WHERE repository_id = ? AND ref = ? AND path = ?')
      .run(repositoryId, ref, path);
    return res.changes > 0;
  }

  /** Pins `ref`'s working tree as the tree a commit takes and records its files, in one transaction. */
  pinTree(repositoryId: string, ref: string): { treeOid: string; entries: TreeEntries } {
    return this.db.transaction(() => {
      const entries = this.workingTree(repositoryId, ref);
      const oid = treeOid(entries);
      this.db
        .prepare(
          `INSERT INTO repo_pinned_trees (repository_id, ref, tree_oid, committed_at)
           VALUES (?, ?, ?, ${SQL_NOW})
           ON CONFLICT (repository_id, ref) DO UPDATE SET
             tree_oid = excluded.tree_oid,
             committed_at = ${SQL_NOW}`,
        )
        .run(repositoryId, ref, oid);
      this.recordTree(repositoryId, oid, entries);
      return { treeOid: oid, entries };
    })();
  }

  /**
   * The files of `commit`'s tree, or null when they were never recorded and can no longer be
   * recovered. Commits made before trees were recorded (migration 131) are recorded here the first
   * time they are needed, while their branch's working tree still hashes to their tree oid.
   */
  committedTree(commit: Pick<RepoCommit, 'repositoryId' | 'ref' | 'treeOid'>): TreeEntries | null {
    if (commit.treeOid === EMPTY_TREE_OID) return {};
    const rows = this.db
      .prepare('SELECT path, blob_oid FROM repo_commit_trees WHERE repository_id = ? AND tree_oid = ?')
      .all(commit.repositoryId, commit.treeOid) as Array<{ path: string; blob_oid: string }>;
    if (rows.length > 0) return Object.fromEntries(rows.map((row) => [row.path, row.blob_oid]));
    const working = this.workingTree(commit.repositoryId, commit.ref);
    if (treeOid(working) !== commit.treeOid) return null;
    this.recordTree(commit.repositoryId, commit.treeOid, working);
    return working;
  }

  /** The oid `ref`'s working tree would have if it were committed now. */
  workingTreeOid(repositoryId: string, ref: string): string {
    return treeOid(this.workingTree(repositoryId, ref));
  }

  /**
   * Replaces `ref`'s working tree with `entries`, as one transaction (a savepoint when the caller
   * already holds one), so a branch moved onto a commit carries exactly that commit's files.
   */
  checkoutTree(repositoryId: string, ref: string, entries: TreeEntries): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM repo_trees WHERE repository_id = ? AND ref = ?').run(repositoryId, ref);
      const insert = this.db.prepare(
        `INSERT INTO repo_trees (repository_id, ref, path, blob_oid, updated_at) VALUES (?, ?, ?, ?, ${SQL_NOW})`,
      );
      for (const [path, blobOid] of Object.entries(entries)) insert.run(repositoryId, ref, path, blobOid);
    })();
  }

  /** `ref`'s staged files: what a commit of it now would hold. */
  workingTree(repositoryId: string, ref: string): TreeEntries {
    return Object.fromEntries(this.list(repositoryId, ref).map((entry) => [entry.path, entry.blobOid]));
  }

  private recordTree(repositoryId: string, oid: string, entries: TreeEntries): void {
    const insert = this.db.prepare(
      `INSERT INTO repo_commit_trees (repository_id, tree_oid, path, blob_oid) VALUES (?, ?, ?, ?)
       ON CONFLICT (repository_id, tree_oid, path) DO NOTHING`,
    );
    for (const [path, blobOid] of Object.entries(entries)) insert.run(repositoryId, oid, path, blobOid);
  }
}
