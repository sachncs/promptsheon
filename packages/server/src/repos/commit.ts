import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  type RepoCommit,
  type RepoCommitInput,
  commitInputPayload,
} from '@promptsheon/shared';

interface CommitRow {
  oid: string;
  repository_id: string;
  ref: string;
  tree_oid: string;
  parents: string;
  author_id: string;
  message: string;
  timestamp: string;
  signature: string | null;
  signed_key_id: string | null;
  signed_at: string | null;
}

function toCommit(row: CommitRow): RepoCommit {
  return {
    oid: row.oid,
    repositoryId: row.repository_id,
    ref: row.ref,
    treeOid: row.tree_oid,
    parents: JSON.parse(row.parents) as string[],
    authorId: row.author_id,
    message: row.message,
    timestamp: row.timestamp,
    signature: row.signature,
    signedKeyId: row.signed_key_id,
    signedAt: row.signed_at,
  };
}

interface CommitInputShape {
  treeOid: string;
  parents: string[];
  authorId: string;
  message: string;
  timestamp: string;
}

/** Deterministic content id of a commit, derived from its tree, parents, author and message. */
export function deriveCommitOid(input: CommitInputShape): string {
  const payload = commitInputPayload(input);
  return createHash('sha256').update(payload).digest('hex');
}

/** SQLite repository for the `repo_commits` table, using prepared statements. */
export class CommitRepo {
  constructor(private db: Database.Database) {}

  listForRef(repositoryId: string, ref: string): RepoCommit[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM repo_commits WHERE repository_id = ? AND ref = ?
         ORDER BY timestamp DESC`,
      )
      .all(repositoryId, ref) as CommitRow[];
    return rows.map(toCommit);
  }

  findByOid(oid: string): RepoCommit | null {
    const row = this.db
      .prepare('SELECT * FROM repo_commits WHERE oid = ?')
      .get(oid) as CommitRow | undefined;
    return row ? toCommit(row) : null;
  }

  /**
   * The commit `oid` only when it belongs to `repositoryId`, else null. Oids are global, so a
   * route that accepts a caller-supplied oid must resolve it here: a bare `findByOid` would let a
   * caller point their branch, tag or merge request at another repository's (and organization's)
   * commit.
   */
  findInRepository(repositoryId: string, oid: string): RepoCommit | null {
    const row = this.db
      .prepare('SELECT * FROM repo_commits WHERE repository_id = ? AND oid = ?')
      .get(repositoryId, oid) as CommitRow | undefined;
    return row ? toCommit(row) : null;
  }

  /**
   * True when `ancestorOid` is `descendantOid` itself or is reachable from it through parent links
   * of `repositoryId`'s commits. A merge uses this to refuse a move that is not a fast-forward,
   * which would silently drop the target branch's newer commits. `UNION` (not `UNION ALL`) keeps
   * the walk finite even over a malformed parent cycle.
   */
  isAncestor(repositoryId: string, ancestorOid: string, descendantOid: string): boolean {
    const row = this.db
      .prepare(
        `WITH RECURSIVE lineage(oid) AS (
           SELECT oid FROM repo_commits WHERE repository_id = ? AND oid = ?
           UNION
           SELECT parent.value
             FROM lineage
             JOIN repo_commits c ON c.repository_id = ? AND c.oid = lineage.oid
             JOIN json_each(c.parents) parent
         )
         SELECT 1 AS present FROM lineage WHERE oid = ? LIMIT 1`,
      )
      .get(repositoryId, descendantOid, repositoryId, ancestorOid) as { present: number } | undefined;
    return row !== undefined;
  }

  create(input: RepoCommitInput): RepoCommit {
    const timestamp = new Date().toISOString();
    const oid = deriveCommitOid({
      treeOid: input.treeOid,
      parents: input.parents,
      authorId: input.authorId,
      message: input.message,
      timestamp,
    });
    this.db
      .prepare(
        `INSERT OR IGNORE INTO repo_commits (
            oid, repository_id, ref, tree_oid, parents,
            author_id, message, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        oid,
        input.repositoryId,
        input.ref,
        input.treeOid,
        JSON.stringify(input.parents),
        input.authorId,
        input.message,
        timestamp,
      );
    return this.findByOid(oid)!;
  }

  attachSignature(oid: string, signature: string, keyId: string, signedAt: string): RepoCommit | null {
    this.db
      .prepare(
        `UPDATE repo_commits
         SET signature = ?, signed_key_id = ?, signed_at = ?
         WHERE oid = ?`,
      )
      .run(signature, keyId, signedAt, oid);
    return this.findByOid(oid);
  }
}
