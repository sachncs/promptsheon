import type { FastifyReply } from 'fastify';
import {
  EvalRunAlreadyActiveError,
  EvalRunCancelForbiddenError,
  EvalRunCapacityError,
  EvalRunResumeForbiddenError,
  EvalRunsStoppingError,
} from '../application/background-eval-runs.js';

/** Seconds a caller refused during shutdown is asked to wait before starting the run again. */
const STOPPING_RETRY_AFTER_SECONDS = 30;

/**
 * Answers the errors of starting, resuming or cancelling a background evaluation run
 * as `{ error: { code, message } }`; returns null for any other error, which
 * the caller rethrows.
 */
export function sendEvalRunError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (error instanceof EvalRunCapacityError) {
    return reply.code(429).send({ error: { code: 'EVAL_RUN_CAPACITY', message: error.message } });
  }
  if (error instanceof EvalRunsStoppingError) {
    return reply.code(503).header('retry-after', String(STOPPING_RETRY_AFTER_SECONDS))
      .send({ error: { code: 'SERVER_STOPPING', message: error.message } });
  }
  if (error instanceof EvalRunAlreadyActiveError) {
    return reply.code(409).send({ error: { code: 'EVAL_RUN_ACTIVE', message: error.message } });
  }
  if (error instanceof EvalRunCancelForbiddenError) {
    return reply.code(403).send({ error: { code: 'EVAL_RUN_CANCEL_FORBIDDEN', message: error.message } });
  }
  if (error instanceof EvalRunResumeForbiddenError) {
    return reply.code(403).send({ error: { code: 'EVAL_RUN_RESUME_FORBIDDEN', message: error.message } });
  }
  return null;
}
