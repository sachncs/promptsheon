import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ModelTaskService } from '../application/model-task-service.js';
import {
  PlaygroundCompleteRequestSchema,
  PlaygroundSweepRequestSchema,
  storedCompleteInput,
  storedSweepInput,
  type SecretSealer,
} from '../application/playground-tasks.js';
import { registerRouteDoc } from '../openapi.js';
import type { OutboundUrlPolicy } from '../security/outbound-url.js';
import { answerModelTask } from './model-tasks.js';
import { allowCallerUrl, parseBody } from './validate.js';

/** Who a playground call runs as for its rate limit and cache namespace. */
function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'unscoped';
}

/** Dependencies of the playground routes. */
export interface PlaygroundRouteDeps {
  /** Runs each playground call as a durable model task. */
  tasks: ModelTaskService;
  /** Seals a caller-supplied API key, and a query-bearing endpoint URL, while they are kept with their task. */
  sealer: SecretSealer;
  /** Where a caller-supplied `baseUrl` may point. */
  outboundPolicy: OutboundUrlPolicy;
}

/**
 * Playground routes — non-mutating surface for prompt iteration.
 *   POST /api/playground/complete — fire one prompt against the
 *     gateway; cache hits are returned for free.
 *   POST /api/playground/sweep — fire N variants (different
 *     temperatures or prompt edits) and return side-by-side.
 *
 * Each call is a durable model task (`playground-complete`,
 * `playground-sweep`), followed and cancelled at `/api/model-tasks/:jobId`.
 * By default the caller waits for its answer, as before, and leaving cancels
 * it; under `Prefer: respond-async` the route answers 202 with the task at
 * once. A caller-supplied `apiKey`, and a `baseUrl` carrying a query or
 * fragment, are kept sealed by the vault while the task lives, so a task run
 * again after a restart still reaches the caller's endpoint; once it ends
 * they are erased, leaving only the endpoint's origin and path.
 *
 * Both run as the calling actor for rate-limit purposes and bill the caller's
 * organization, under the cost caps even when the caller supplies its own
 * `apiKey` (the caps are an organization policy). A caller with no
 * organization answers 401 `NO_ORG_CONTEXT`; a refused call answers 402. A
 * caller-supplied `baseUrl` must pass `outboundPolicy`, and comes with a
 * caller-supplied `apiKey`: one without answers 422 `VALIDATION_ERROR` before
 * any task is queued, as the server's own key never goes to a caller's
 * endpoint.
 */
export function registerPlaygroundRoutes(app: FastifyInstance, deps: PlaygroundRouteDeps) {
  app.post('/api/playground/complete', async (request, reply) => {
    const parsed = parseBody(reply, PlaygroundCompleteRequestSchema, request.body);
    if (!parsed.ok) return;
    if (!(await allowCallerUrl(reply, parsed.data.baseUrl, deps.outboundPolicy))) return;
    return answerModelTask(request, reply, deps.tasks, 'playground-complete', storedCompleteInput(parsed.data, actorOf(request), deps.sealer));
  });
  registerRouteDoc({
    method: 'post', path: '/api/playground/complete', tags: ['playground'], body: PlaygroundCompleteRequestSchema,
    summary: 'Complete one prompt through the gateway, as a durable model task. Answers with the completion when it ends (leaving cancels it), or at once with the task (202) under Prefer: respond-async',
  });

  app.post('/api/playground/sweep', async (request, reply) => {
    const parsed = parseBody(reply, PlaygroundSweepRequestSchema, request.body);
    if (!parsed.ok) return;
    if (!(await allowCallerUrl(reply, parsed.data.base.baseUrl, deps.outboundPolicy))) return;
    return answerModelTask(request, reply, deps.tasks, 'playground-sweep', storedSweepInput(parsed.data, actorOf(request), deps.sealer));
  });
  registerRouteDoc({
    method: 'post', path: '/api/playground/sweep', tags: ['playground'], body: PlaygroundSweepRequestSchema,
    summary: 'Complete up to ten prompt or temperature variants side by side, as a durable model task. Answers with every variant when it ends (leaving cancels it), or at once with the task (202) under Prefer: respond-async',
  });
}
