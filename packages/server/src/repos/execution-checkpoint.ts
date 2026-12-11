import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { CheckpointState } from '../application/execution-ports.js';
import { ExecutionLeaseLostError, type ExecutionLease } from './execution-job.js';

/**
 * Persisted state and output of one completed step, used to skip finished steps when a job is
 * recovered.
 */
export interface ExecutionCheckpoint {
  executionId: string;
  stepId: string;
  state: CheckpointState;
  output: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

interface CheckpointRow {
  execution_id: string;
  step_id: string;
  state: CheckpointState;
  output: string;
  metadata: string;
  created_at: string;
}

/** Durable per-step checkpoint storage for recoverable executions. */
export class ExecutionCheckpointRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Saves a step. With `lease`, the save is one statement that writes only
   * while that attempt still holds the job's lease, and throws
   * {@link ExecutionLeaseLostError} otherwise, so a superseded attempt cannot
   * overwrite the journal of the attempt that replaced it.
   */
  save(input: Omit<ExecutionCheckpoint, 'createdAt'>, lease?: ExecutionLease): ExecutionCheckpoint {
    const createdAt = new Date().toISOString();
    const values = [input.executionId, input.stepId, input.state, input.output, JSON.stringify(input.metadata), createdAt];
    const upsert = `ON CONFLICT(execution_id, step_id) DO UPDATE SET
        state = excluded.state, output = excluded.output, metadata = excluded.metadata, created_at = excluded.created_at`;
    if (!lease) {
      this.db.prepare(`
        INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ${upsert}
      `).run(...values);
      return { ...input, createdAt };
    }
    const written = this.db.prepare(`
      INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM execution_jobs
        WHERE id = ? AND state = 'running' AND lease_owner = ? AND attempts = ?
      )
      ${upsert}
    `).run(...values, input.executionId, lease.owner, lease.attempt).changes;
    if (written === 0) throw new ExecutionLeaseLostError(input.executionId);
    return { ...input, createdAt };
  }

  list(executionId: string): ExecutionCheckpoint[] {
    const rows = this.db.prepare(
      'SELECT * FROM execution_checkpoints WHERE execution_id = ? ORDER BY created_at ASC, step_id ASC',
    ).all(executionId) as CheckpointRow[];
    return rows.map((row) => ({
      executionId: row.execution_id,
      stepId: row.step_id,
      state: row.state,
      output: row.output,
      metadata: z.record(z.string(), z.unknown()).parse(JSON.parse(row.metadata)),
      createdAt: row.created_at,
    }));
  }

  clear(executionId: string): number {
    return this.db.prepare('DELETE FROM execution_checkpoints WHERE execution_id = ?').run(executionId).changes;
  }
}
