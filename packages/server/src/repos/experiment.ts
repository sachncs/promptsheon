import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  buildSignificanceReport,
  type SignificanceOptions,
  type SignificanceReport,
  type VariantStats,
} from '../analysis/significance.js';
import { SQL_NOW } from './sql-time.js';

/** One arm of an experiment on a release, with its configuration and traffic weight. */
export interface ExperimentVariant {
  id: string;
  releaseId: string;
  label: string;
  config: string;
  weight: number;
  createdAt: string;
}

/** The outcome of one case under one variant. */
export interface ExperimentAssignment {
  id: string;
  experimentId: string;
  caseId: string;
  variantId: string;
  outcome: string;
  createdAt: string;
}

interface VariantRow {
  id: string;
  release_id: string;
  label: string;
  config: string;
  weight: number;
  created_at: string;
}

interface AssignmentRow {
  id: string;
  experiment_id: string;
  case_id: string;
  variant_id: string;
  outcome: string;
  created_at: string;
}

function toVariant(r: VariantRow): ExperimentVariant {
  return {
    id: r.id,
    releaseId: r.release_id,
    label: r.label,
    config: r.config,
    weight: r.weight,
    createdAt: r.created_at,
  };
}

function toAssignment(r: AssignmentRow): ExperimentAssignment {
  return {
    id: r.id,
    experimentId: r.experiment_id,
    caseId: r.case_id,
    variantId: r.variant_id,
    outcome: r.outcome,
    createdAt: r.created_at,
  };
}

/** Joins a release (aliased `r`) to the organization that owns its capability. */
const RELEASE_OWNER = `
  JOIN capabilities c ON c.id = r.capability_id
  JOIN projects p ON p.id = c.project_id
  JOIN workspaces w ON w.id = p.workspace_id`;

/**
 * SQLite repository for the `experiment_variants` table, using prepared statements.
 * Experiments are owned through their release; callers serving a tenant check
 * ownership with {@link ExperimentRepo.isReleaseInOrg} or
 * {@link ExperimentRepo.findVariantInOrg} before using the release-keyed methods.
 */
export class ExperimentRepo {
  constructor(private db: Database.Database) {}

  /** Whether release `releaseId` belongs to the organization. */
  isReleaseInOrg(releaseId: string, organizationId: string): boolean {
    return this.db
      .prepare(`SELECT 1 FROM releases r ${RELEASE_OWNER} WHERE r.id = ? AND w.org_id = ?`)
      .get(releaseId, organizationId) !== undefined;
  }

  /** The variant `id` when its release belongs to the organization, otherwise null. */
  findVariantInOrg(id: string, organizationId: string): ExperimentVariant | null {
    const row = this.db
      .prepare(
        `SELECT v.* FROM experiment_variants v
         JOIN releases r ON r.id = v.release_id ${RELEASE_OWNER}
         WHERE v.id = ? AND w.org_id = ?`,
      )
      .get(id, organizationId) as VariantRow | undefined;
    return row ? toVariant(row) : null;
  }

  listVariants(releaseId: string): ExperimentVariant[] {
    const rows = this.db
      .prepare('SELECT * FROM experiment_variants WHERE release_id = ? ORDER BY created_at ASC')
      .all(releaseId) as VariantRow[];
    return rows.map(toVariant);
  }

  createVariant(input: {
    releaseId: string;
    label: string;
    config: string;
    weight: number;
  }): ExperimentVariant {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO experiment_variants (id, release_id, label, config, weight, created_at)
         VALUES (?, ?, ?, ?, ?, ${SQL_NOW})`,
      )
      .run(id, input.releaseId, input.label, input.config, input.weight);
    const row = this.db
      .prepare('SELECT * FROM experiment_variants WHERE id = ? AND release_id = ?')
      .get(id, input.releaseId) as VariantRow | undefined;
    if (!row) throw new Error(`experiment variant ${id} was not recorded`);
    return toVariant(row);
  }

  recordAssignment(input: {
    experimentId: string;
    caseId: string;
    variantId: string;
    outcome: string;
  }): ExperimentAssignment {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO experiment_assignments (id, experiment_id, case_id, variant_id, outcome, created_at)
         VALUES (?, ?, ?, ?, ?, ${SQL_NOW})`,
      )
      .run(id, input.experimentId, input.caseId, input.variantId, input.outcome);
    return {
      id,
      experimentId: input.experimentId,
      caseId: input.caseId,
      variantId: input.variantId,
      outcome: input.outcome,
      createdAt: new Date().toISOString(),
    };
  }

  listAssignments(experimentId: string): ExperimentAssignment[] {
    const rows = this.db
      .prepare('SELECT * FROM experiment_assignments WHERE experiment_id = ? ORDER BY created_at ASC')
      .all(experimentId) as AssignmentRow[];
    return rows.map(toAssignment);
  }

  /**
   * Side-by-side comparison of variants. Pass-rate is over conclusive
   * (pass or fail) assignments only; error and borderline outcomes are
   * counted in `unscored`, matching {@link ExperimentRepo.variantStats}.
   */
  compare(releaseId: string): Array<{ label: string; cases: number; unscored: number; passRate: number; weight: number }> {
    const weights = new Map(this.listVariants(releaseId).map((v) => [v.label, v.weight]));
    return this.variantStats(releaseId).map((v) => ({
      label: v.label,
      cases: v.cases,
      unscored: v.unscored,
      passRate: v.passRate,
      weight: weights.get(v.label) ?? 0,
    }));
  }

  /**
   * Per-variant counts in the shape the significance module expects.
   * `cases` is the conclusive denominator (`passes + fails`); borderline,
   * error and unrecognised outcomes are excluded and reported in `unscored`
   * so every statistical method sees identical data.
   */
  variantStats(releaseId: string): VariantStats[] {
    return this.listVariants(releaseId).map((v) => {
      const assignments = this.listAssignments(v.id);
      const passes = assignments.filter((a) => a.outcome === 'pass').length;
      const fails = assignments.filter((a) => a.outcome === 'fail').length;
      const cases = passes + fails;
      return {
        label: v.label,
        cases,
        passes,
        fails,
        passRate: cases > 0 ? passes / cases : 0,
        unscored: assignments.length - cases,
      };
    });
  }

  /**
   * Statistical-significance summary for a release's variants: pairwise
   * Fisher exact tests with Wilson/Newcombe intervals plus a seeded Bayesian
   * beta-binomial summary. See {@link buildSignificanceReport} for the
   * winner and `inconclusive` rules.
   *
   * Returns null when no variant has any conclusive observation.
   */
  summarize(releaseId: string, options: SignificanceOptions = {}): SignificanceReport | null {
    return buildSignificanceReport(this.variantStats(releaseId), options);
  }
}
