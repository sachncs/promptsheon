import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { SQL_NOW } from './sql-time.js';

/** Review state of an incident proposal: `open`, `accepted` or `rejected`. */
export type IncidentStatus = 'open' | 'accepted' | 'rejected';

/** A failure proposed as a new evaluation case, with its source, severity and review outcome. */
export interface IncidentProposal {
  id: string;
  suiteId: string;
  caseId: string;
  sourceKind: 'execution_failure' | 'manual';
  sourceRef: string | null;
  inputText: string;
  expectedText: string;
  severity: 'low' | 'medium' | 'high';
  status: IncidentStatus;
  proposedBy: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  notes: string | null;
  createdAt: string;
}

interface Row {
  id: string;
  suite_id: string;
  case_id: string;
  source_kind: 'execution_failure' | 'manual';
  source_ref: string | null;
  input_text: string;
  expected_text: string;
  severity: 'low' | 'medium' | 'high';
  status: IncidentStatus;
  proposed_by: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  notes: string | null;
  created_at: string;
}

function toProp(r: Row): IncidentProposal {
  return {
    id: r.id,
    suiteId: r.suite_id,
    caseId: r.case_id,
    sourceKind: r.source_kind,
    sourceRef: r.source_ref,
    inputText: r.input_text,
    expectedText: r.expected_text,
    severity: r.severity,
    status: r.status,
    proposedBy: r.proposed_by,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at,
    notes: r.notes,
    createdAt: r.created_at,
  };
}

/** Joins a proposal (aliased `i`) to the organization that owns its suite's capability. */
const OWNED_BY_ORG = `
  JOIN eval_suites s ON s.id = i.suite_id
  JOIN capabilities c ON c.id = s.capability_id
  JOIN projects p ON p.id = c.project_id
  JOIN workspaces w ON w.id = p.workspace_id`;

/**
 * SQLite repository for the `eval_incident_proposals` table, using prepared
 * statements. Proposals are owned through their suite's capability; every
 * operation is scoped to one organization, and another organization's
 * proposal or suite behaves exactly like a missing one.
 */
export class IncidentRepo {
  constructor(private readonly db: Database.Database) {}

  /** The organization's proposals, newest first, optionally filtered by suite and status. */
  listInOrg(organizationId: string, filter?: { suiteId?: string; status?: IncidentStatus }): IncidentProposal[] {
    let where = 'w.org_id = ?';
    const params: unknown[] = [organizationId];
    if (filter?.suiteId) {
      where += ' AND i.suite_id = ?';
      params.push(filter.suiteId);
    }
    if (filter?.status) {
      where += ' AND i.status = ?';
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(`SELECT i.* FROM eval_incident_proposals i ${OWNED_BY_ORG} WHERE ${where} ORDER BY i.created_at DESC, i.id`)
      .all(...params) as Row[];
    return rows.map(toProp);
  }

  /** The organization's proposal `id`, or null when it does not exist in that organization. */
  findByIdInOrg(id: string, organizationId: string): IncidentProposal | null {
    const row = this.db
      .prepare(`SELECT i.* FROM eval_incident_proposals i ${OWNED_BY_ORG} WHERE i.id = ? AND w.org_id = ?`)
      .get(id, organizationId) as Row | undefined;
    return row ? toProp(row) : null;
  }

  /** Whether evaluation suite `suiteId` belongs to the organization. */
  isSuiteInOrg(suiteId: string, organizationId: string): boolean {
    return this.db.prepare(
      `SELECT 1 FROM eval_suites s
       JOIN capabilities c ON c.id = s.capability_id
       JOIN projects p ON p.id = c.project_id
       JOIN workspaces w ON w.id = p.workspace_id
       WHERE s.id = ? AND w.org_id = ?`,
    ).get(suiteId, organizationId) !== undefined;
  }

  /**
   * Proposes a case for the organization's suite; null when the suite does not
   * exist in that organization.
   */
  createInOrg(organizationId: string, input: {
    suiteId: string;
    caseId: string;
    sourceKind: 'execution_failure' | 'manual';
    sourceRef: string | null;
    inputText: string;
    expectedText: string;
    severity: 'low' | 'medium' | 'high';
    proposedBy: string;
    notes?: string;
  }): IncidentProposal | null {
    if (!this.isSuiteInOrg(input.suiteId, organizationId)) return null;
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO eval_incident_proposals (id, suite_id, case_id, source_kind, source_ref,
            input_text, expected_text, severity, status, proposed_by, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ${SQL_NOW})`,
      )
      .run(
        id,
        input.suiteId,
        input.caseId,
        input.sourceKind,
        input.sourceRef,
        input.inputText,
        input.expectedText,
        input.severity,
        input.proposedBy,
        input.notes ?? null,
      );
    return this.findByIdInOrg(id, organizationId);
  }

  /** Records the review of the organization's proposal; null when it does not exist in that organization. */
  decideInOrg(
    id: string,
    organizationId: string,
    reviewerId: string,
    status: 'accepted' | 'rejected',
    notes: string | null,
  ): IncidentProposal | null {
    if (!this.findByIdInOrg(id, organizationId)) return null;
    this.db
      .prepare(
        `UPDATE eval_incident_proposals
         SET status = ?, reviewed_by = ?, reviewed_at = ${SQL_NOW}, notes = ?
         WHERE id = ?`,
      )
      .run(status, reviewerId, notes, id);
    return this.findByIdInOrg(id, organizationId);
  }
}
