import type { AppendEvidenceInput, EvidenceRecord, EvidenceRepo } from '../../src/repos/evidence.js';

/**
 * Evidence writer that collects every appended input into `written`, in
 * order, and answers with a record built from it. The record's id, hash and
 * timestamps are placeholders: tests assert on what was appended, not on
 * what storage would assign.
 */
export function recordingEvidenceWriter(written: AppendEvidenceInput[]): Pick<EvidenceRepo, 'append'> {
  return {
    append: (input) => {
      written.push(input);
      return toRecord(input, written.length);
    },
  };
}

function toRecord(input: AppendEvidenceInput, sequence: number): EvidenceRecord {
  const now = new Date().toISOString();
  return {
    id: `evidence-${sequence}`,
    eventType: input.eventType,
    schemaVersion: '1.0',
    occurredAt: input.occurredAt ?? now,
    organizationId: input.organizationId,
    workspaceId: input.workspaceId ?? null,
    correlationId: input.correlationId,
    traceId: input.traceId ?? null,
    executionId: input.executionId ?? null,
    agentHash: input.agentHash ?? null,
    stepId: input.stepId ?? null,
    retentionClass: input.retentionClass ?? 'execution',
    payload: input.payload,
    payloadHash: '',
    createdAt: now,
  };
}
