import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  MergeRequest,
  MergeRequestApproval,
  MergeRequestComment,
  MergeRequestCreateInput,
  MergeRequestDecisionInput,
} from '@promptsheon/shared';

interface MRRow {
  id: string;
  repository_id: string;
  number: number;
  title: string;
  description: string | null;
  source_branch: string;
  target_branch: string;
  source_commit_oid: string;
  merge_commit_oid: string | null;
  author_id: string;
  status: MergeRequest['status'];
  requested_reviewers: string;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
}

interface ApprovalRow {
  merge_request_id: string;
  user_id: string;
  decision: 'approve' | 'request_changes';
  comment_id: string | null;
  created_at: string;
}

interface CommentRow {
  id: string;
  merge_request_id: string;
  author_id: string;
  path: string | null;
  body: string;
  created_at: string;
}

/** Thrown inside a merge transaction to roll back the branch move when the request is no longer open. */
class MergeConflictError extends Error {
  constructor() {
    super('merge request is no longer open');
    this.name = 'MergeConflictError';
  }
}

/** SQLite repository for the `merge_requests` table, using prepared statements. */
export class MergeRequestRepo {
  constructor(private db: Database.Database) {}

  listOpen(repositoryId: string): MergeRequest[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM merge_requests WHERE repository_id = ? AND status = 'open'
         ORDER BY number DESC`,
      )
      .all(repositoryId) as MRRow[];
    return rows.map((row) => this.toMR(row));
  }

  listAll(repositoryId: string): MergeRequest[] {
    const rows = this.db
      .prepare('SELECT * FROM merge_requests WHERE repository_id = ? ORDER BY number DESC')
      .all(repositoryId) as MRRow[];
    return rows.map((row) => this.toMR(row));
  }

  findById(id: string): MergeRequest | null {
    const row = this.db
      .prepare('SELECT * FROM merge_requests WHERE id = ?')
      .get(id) as MRRow | undefined;
    return row ? this.toMR(row) : null;
  }

  /**
   * The committed tree `id`'s target branch had just before the request merged onto it, or null
   * when the request has not merged or merged before bases were recorded (migration 134).
   */
  mergeBaseTreeOf(id: string, repositoryId: string): string | null {
    const row = this.db
      .prepare('SELECT merge_base_tree_oid FROM merge_requests WHERE id = ? AND repository_id = ?')
      .get(id, repositoryId) as { merge_base_tree_oid: string | null } | undefined;
    return row?.merge_base_tree_oid ?? null;
  }

  nextNumber(repositoryId: string): number {
    const row = this.db
      .prepare('SELECT MAX(number) AS max FROM merge_requests WHERE repository_id = ?')
      .get(repositoryId) as { max: number | null };
    return (row?.max ?? 0) + 1;
  }

  create(input: MergeRequestCreateInput): MergeRequest {
    const id = randomUUID();
    const now = new Date().toISOString();
    const number = this.nextNumber(input.repositoryId);
    this.db
      .prepare(
        `INSERT INTO merge_requests (
            id, repository_id, number, title, description,
            source_branch, target_branch, source_commit_oid,
            author_id, requested_reviewers, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.repositoryId,
        number,
        input.title,
        input.description ?? null,
        input.sourceBranch,
        input.targetBranch,
        input.sourceCommitOid,
        input.authorId,
        JSON.stringify(input.requestedReviewers ?? []),
        now,
        now,
      );
    return this.findById(id)!;
  }

  /**
   * Close an open merge request. Returns null, changing nothing, when the request is not open: a
   * merged request must keep its merge record, so it can never be closed afterwards.
   */
  close(id: string, repositoryId: string): MergeRequest | null {
    const res = this.db
      .prepare(
        `UPDATE merge_requests SET status = 'closed', updated_at = ? WHERE id = ? AND repository_id = ? AND status = 'open'`,
      )
      .run(new Date().toISOString(), id, repositoryId);
    return res.changes > 0 ? this.findById(id) : null;
  }

  /**
   * Mark an open merge request merged and move its target branch to `commitOid`, atomically.
   *
   * Both writes are compare-and-set: the request must still be open and the target branch head
   * must still be `expectedTargetHead`, the value the caller checked its gates against. If either
   * changed in between (a concurrent merge, a replay, another merge moving the branch) nothing is
   * written and null is returned, so a request is merged at most once and never over a head the
   * caller did not inspect.
   *
   * `landTree` runs inside the same transaction once the head has moved: it gives the target branch
   * the merged commit's files. If it throws, nothing is written and the error propagates.
   * `baseTreeOid`, the target's committed tree before the move, is recorded with the merge so the
   * merged change can still be diffed (see {@link mergeBaseTreeOf}).
   */
  completeMerge(
    input: {
      id: string;
      repositoryId: string;
      targetBranch: string;
      expectedTargetHead: string | null;
      commitOid: string;
      baseTreeOid: string;
    },
    landTree: () => void,
  ): MergeRequest | null {
    const merged = this.db.transaction((): boolean => {
      const now = new Date().toISOString();
      const moved = this.db
        .prepare(
          `UPDATE branches SET head_commit_oid = ?, updated_at = ?
            WHERE repository_id = ? AND name = ? AND head_commit_oid IS ?`,
        )
        .run(input.commitOid, now, input.repositoryId, input.targetBranch, input.expectedTargetHead);
      if (moved.changes === 0) return false;
      landTree();
      const marked = this.db
        .prepare(
          `UPDATE merge_requests SET status = 'merged', merge_commit_oid = ?, merge_base_tree_oid = ?, updated_at = ?, merged_at = ?
            WHERE id = ? AND repository_id = ? AND status = 'open'`,
        )
        .run(input.commitOid, input.baseTreeOid, now, now, input.id, input.repositoryId);
      if (marked.changes === 0) throw new MergeConflictError();
      return true;
    });
    try {
      return merged() ? this.findById(input.id) : null;
    } catch (err) {
      if (err instanceof MergeConflictError) return null;
      throw err;
    }
  }

  decide(mrId: string, input: MergeRequestDecisionInput, comment: MergeRequestComment | null): MergeRequestApproval {
    this.db
      .prepare(
        `INSERT INTO merge_request_approvals (
            merge_request_id, user_id, decision, comment_id, created_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (merge_request_id, user_id) DO UPDATE SET
          decision = excluded.decision,
          comment_id = excluded.comment_id,
          created_at = excluded.created_at`,
      )
      .run(mrId, input.userId, input.decision, comment?.id ?? null, new Date().toISOString());
    return {
      mergeRequestId: mrId,
      userId: input.userId,
      decision: input.decision,
      commentId: comment?.id ?? null,
      createdAt: new Date().toISOString(),
    };
  }

  addComment(c: Omit<MergeRequestComment, 'id' | 'createdAt'>): MergeRequestComment {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO merge_request_comments (id, merge_request_id, author_id, path, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, c.mergeRequestId, c.authorId, c.path, c.body, now);
    return { ...c, id, createdAt: now };
  }

  listComments(mrId: string): MergeRequestComment[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM merge_request_comments WHERE merge_request_id = ? ORDER BY created_at ASC',
      )
      .all(mrId) as CommentRow[];
    return rows.map((r) => ({
      id: r.id,
      mergeRequestId: r.merge_request_id,
      authorId: r.author_id,
      path: r.path,
      body: r.body,
      createdAt: r.created_at,
    }));
  }

  listApprovals(mrId: string): MergeRequestApproval[] {
    return this.approvalsFor(mrId);
  }

  private toMR(row: MRRow): MergeRequest {
    const approvals = this.approvalsFor(row.id);
    return {
      id: row.id,
      repositoryId: row.repository_id,
      number: row.number,
      title: row.title,
      description: row.description,
      sourceBranch: row.source_branch,
      targetBranch: row.target_branch,
      sourceCommitOid: row.source_commit_oid,
      mergeCommitOid: row.merge_commit_oid,
      authorId: row.author_id,
      status: row.status,
      approvedBy: approvals.filter((a) => a.decision === 'approve').map((a) => a.userId),
      requestedReviewers: JSON.parse(row.requested_reviewers) as string[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      mergedAt: row.merged_at,
    };
  }

  private approvalsFor(mrId: string): MergeRequestApproval[] {
    const rows = this.db
      .prepare('SELECT * FROM merge_request_approvals WHERE merge_request_id = ?')
      .all(mrId) as ApprovalRow[];
    return rows.map((r) => ({
      mergeRequestId: r.merge_request_id,
      userId: r.user_id,
      decision: r.decision,
      commentId: r.comment_id,
      createdAt: r.created_at,
    }));
  }
}
