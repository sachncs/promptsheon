import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  MutationAuthorType,
  MutationEvaluationStatus,
  MutationKind,
  MutationProposal,
  MutationProposalStatus,
  MutationRisk,
} from '@promptsheon/shared';
import { SQL_NOW } from './sql-time.js';

interface MutationProposalRow {
  id: string;
  organization_id: string;
  source_hash: string;
  candidate_hash: string | null;
  mutation_kind: MutationKind;
  changes_json: string;
  rationale: string;
  expected_outcome: string;
  author_type: MutationAuthorType;
  author_id: string;
  risk: MutationRisk;
  confidence: number;
  baseline_score: number | null;
  candidate_score: number | null;
  evaluation_status: MutationEvaluationStatus;
  status: MutationProposalStatus;
  evaluation_run_id: string | null;
  baseline_run_id: string | null;
  decision_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
  promoted_release_id: string | null;
  promoted_at: string | null;
}

function toProposal(row: MutationProposalRow): MutationProposal {
  return {
    id: row.id,
    organizationId: row.organization_id,
    sourceHash: row.source_hash,
    candidateHash: row.candidate_hash,
    mutationKind: row.mutation_kind,
    changes: JSON.parse(row.changes_json) as Record<string, unknown>,
    rationale: row.rationale,
    expectedOutcome: row.expected_outcome,
    authorType: row.author_type,
    authorId: row.author_id,
    risk: row.risk,
    confidence: row.confidence,
    baselineScore: row.baseline_score,
    candidateScore: row.candidate_score,
    evaluationStatus: row.evaluation_status,
    status: row.status,
    evaluationRunId: row.evaluation_run_id,
    baselineRunId: row.baseline_run_id,
    decisionReason: row.decision_reason,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    promotedReleaseId: row.promoted_release_id,
    promotedAt: row.promoted_at,
  };
}

/**
 * Raised when an organization files a proposal it already has: the same
 * changes to the same source manifest. Carries the proposal already filed.
 */
export class MutationProposalExistsError extends Error {
  constructor(public readonly existing: MutationProposal) {
    super(`mutation proposal ${existing.id} already proposes these changes to manifest ${existing.sourceHash}`);
    this.name = 'MutationProposalExistsError';
  }
}

/** Whether `error` is SQLite refusing a second proposal of the same changes to the same source. */
function isDuplicateProposal(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'SQLITE_CONSTRAINT_UNIQUE'
    && error.message.includes('mutation_proposals.');
}

/** SQLite repository for the `mutation_proposals` table, using prepared statements. */
export class MutationProposalRepo {
  constructor(private readonly db: Database.Database) {}

  listInOrg(organizationId: string, filter: { status?: MutationProposalStatus; sourceHash?: string } = {}): MutationProposal[] {
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [organizationId];
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.sourceHash) {
      clauses.push('source_hash = ?');
      params.push(filter.sourceHash);
    }
    const rows = this.db
      .prepare(`SELECT * FROM mutation_proposals WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
      .all(...params) as MutationProposalRow[];
    return rows.map(toProposal);
  }

  findInOrg(id: string, organizationId: string): MutationProposal | null {
    const row = this.db
      .prepare('SELECT * FROM mutation_proposals WHERE id = ? AND organization_id = ?')
      .get(id, organizationId) as MutationProposalRow | undefined;
    return row ? toProposal(row) : null;
  }

  /**
   * File a proposal. The same changes to the same source manifest are one
   * proposal per organization, however many times they are filed.
   *
   * @throws MutationProposalExistsError when the organization already has it.
   */
  create(input: {
    organizationId: string;
    sourceHash: string;
    candidateHash?: string;
    mutationKind: MutationKind;
    changes: Record<string, unknown>;
    rationale: string;
    expectedOutcome: string;
    authorType: MutationAuthorType;
    authorId: string;
    risk: MutationRisk;
    confidence: number;
    evaluationRunId?: string;
  }): MutationProposal {
    const id = randomUUID();
    const changesJson = JSON.stringify(input.changes);
    try {
      this.db.prepare(
        `INSERT INTO mutation_proposals
         (id, organization_id, source_hash, candidate_hash, mutation_kind, changes_json,
         rationale, expected_outcome, author_type, author_id, risk, confidence,
         baseline_score, candidate_score, evaluation_status, evaluation_run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW}, ${SQL_NOW})`,
      ).run(
        id,
        input.organizationId,
        input.sourceHash,
        input.candidateHash ?? null,
        input.mutationKind,
        changesJson,
        input.rationale,
        input.expectedOutcome,
        input.authorType,
        input.authorId,
        input.risk,
        input.confidence,
        null,
        null,
        'pending',
        input.evaluationRunId ?? null,
      );
    } catch (error) {
      const existing = isDuplicateProposal(error) ? this.findByChangesInOrg(input.organizationId, input.sourceHash, changesJson) : null;
      if (existing) throw new MutationProposalExistsError(existing);
      throw error;
    }
    return this.findInOrg(id, input.organizationId)!;
  }

  private findByChangesInOrg(organizationId: string, sourceHash: string, changesJson: string): MutationProposal | null {
    const row = this.db
      .prepare('SELECT * FROM mutation_proposals WHERE organization_id = ? AND source_hash = ? AND changes_json = ?')
      .get(organizationId, sourceHash, changesJson) as MutationProposalRow | undefined;
    return row ? toProposal(row) : null;
  }

  recordEvaluation(input: {
    id: string;
    organizationId: string;
    baselineScore: number;
    candidateScore: number;
    passThreshold: number;
    evaluationRunId?: string;
    baselineRunId?: string;
  }): MutationProposal | null {
    const status: MutationEvaluationStatus = input.evaluationRunId
      && input.candidateScore >= input.baselineScore
      && input.candidateScore >= input.passThreshold
      ? 'passed'
      : 'failed';
    this.db.prepare(
      `UPDATE mutation_proposals
       SET baseline_score = ?, candidate_score = ?, evaluation_status = ?, evaluation_run_id = COALESCE(?, evaluation_run_id),
           baseline_run_id = COALESCE(?, baseline_run_id), updated_at = ${SQL_NOW}
       WHERE id = ? AND organization_id = ? AND status = 'proposed'`,
    ).run(
      input.baselineScore,
      input.candidateScore,
      status,
      input.evaluationRunId ?? null,
      input.baselineRunId ?? null,
      input.id,
      input.organizationId,
    );
    return this.findInOrg(input.id, input.organizationId);
  }

  decide(input: {
    id: string;
    organizationId: string;
    status: Extract<MutationProposalStatus, 'approved' | 'rejected' | 'abandoned'>;
    reviewerId: string;
    reason: string;
  }): MutationProposal | null {
    const candidateRequirement = input.status === 'approved'
      ? " AND status = 'validated' AND candidate_hash IS NOT NULL AND evaluation_status = 'passed' AND evaluation_run_id IS NOT NULL"
      : " AND status IN ('proposed', 'validated')";
    const result = this.db.prepare(
      `UPDATE mutation_proposals
       SET status = ?, reviewed_by = ?, reviewed_at = ${SQL_NOW}, decision_reason = ?
       WHERE id = ? AND organization_id = ?${candidateRequirement}`,
    ).run(input.status, input.reviewerId, input.reason, input.id, input.organizationId);
    if (result.changes === 0) return null;
    return this.findInOrg(input.id, input.organizationId);
  }

  markValidated(id: string, organizationId: string): MutationProposal | null {
    this.db.prepare(
      `UPDATE mutation_proposals
       SET status = 'validated', updated_at = ${SQL_NOW}
       WHERE id = ? AND organization_id = ? AND status = 'proposed' AND candidate_hash IS NOT NULL`,
    ).run(id, organizationId);
    return this.findInOrg(id, organizationId);
  }

  markPromoted(id: string, organizationId: string, releaseId: string): MutationProposal | null {
    this.db.prepare(
      `UPDATE mutation_proposals
       SET promoted_release_id = ?, promoted_at = ${SQL_NOW}
       WHERE id = ? AND organization_id = ? AND status = 'approved' AND promoted_release_id IS NULL`,
    ).run(releaseId, id, organizationId);
    return this.findInOrg(id, organizationId);
  }
}
