import { randomUUID } from 'node:crypto';
import type { ModelCallObserver } from '../hardening/cost-caps.js';
import type { EvidenceRecorder } from './evidence-sink.js';

/**
 * Records every model call admitted outside an execution (planning,
 * elicitation, compiling, judging, the gateway routes, auto-eval) as a
 * `model.called` evidence event. Calls with no organization to bill are
 * refused before they reach a provider and have no tenant to record under.
 *
 * Only counts, costs and the refusal reason are written: never prompt or
 * output text.
 */
export function evidenceModelCallObserver(evidence: Pick<EvidenceRecorder, 'record'>): ModelCallObserver {
  return {
    observe(call) {
      const organizationId = call.scope.orgId;
      if (organizationId === undefined) return;
      evidence.record({
        eventType: 'model.called',
        organizationId,
        correlationId: randomUUID(),
        payload: {
          path: 'spend-gate',
          capabilityId: call.scope.capabilityId,
          model: call.modelId,
          attempt: call.attempt,
          fallback: call.attempt > 1,
          outcome: call.outcome,
          usageReported: call.usageReported,
          costUsd: call.costUsd,
          latencyMs: call.latencyMs,
          promptTokens: call.prompt?.promptTokens ?? 0,
          cacheReadTokens: call.prompt?.cacheReadTokens ?? 0,
          cacheWriteTokens: call.prompt?.cacheWriteTokens ?? 0,
          ...(call.reason === undefined ? {} : { reason: call.reason }),
        },
      });
    },
  };
}
