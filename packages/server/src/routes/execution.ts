import { isTerminalExecutionState } from '@promptsheon/shared';
import type { ExecutionJob } from '../repos/execution-job.js';
import type { RunEventReader } from '../sse/streamer.js';
import { ServerStoppingError } from '../application/durable-execution-service.js';
import { runRefusalOf, sendRunRefused, sendServerStopping } from './error-handler.js';
import { abortOnClientDisconnect } from './client-disconnect.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ExecutionRepo } from '../repos/execution.js';
import {
  ReplayBusyError,
  ReplayManifestMissingError,
  ReplayNotFoundError,
  type ExecutionReplayService,
  type ReplayRunView,
} from '../application/execution-replay-service.js';
import { ManifestRunCancelForbiddenError, type ManifestRunService } from '../application/manifest-run-service.js';
import { ReplayInputsUnavailableError } from '../repos/execution.js';
import type { ExecutionService } from '../application/execution-service.js';
import { canaryRequestContextOf } from '../application/canary-routing.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { NotFoundError } from '@promptsheon/shared';
import type { SseHub } from '../sse/hub.js';
import { ExecutionSseStreamer } from '../sse/streamer.js';
import { actingMemberId, requireOrganizationId, requireOrgMember } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { prefersRespondAsync } from './prefer.js';
import type { EvidenceRecorder } from '../observability/evidence-sink.js';

const ListExecutionsQuerySchema = z.object({
  capabilityVersionId: z.string().min(1).optional(),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
});

const ExecuteManifestSchema = z.object({
  manifestHash: z.string().min(1),
  inputs: z.record(z.string(), z.unknown()),
  environment: z.string().optional().default('dev'),
  traceId: z.string().optional(),
  preview: z.boolean().default(false),
});

const ExecutionParamsSchema = z.object({
  id: z.string().min(1).max(200),
});

const LatestRunQuerySchema = z.object({ manifestHash: z.string().min(1).max(200) });

/** Answers a replay that could not be queued with its status and code; anything else propagates. */
function sendReplayError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ReplayInputsUnavailableError) {
    return reply.code(409).send({ error: { code: 'REPLAY_INPUTS_UNAVAILABLE', message: error.message } });
  }
  if (error instanceof ReplayNotFoundError) {
    return reply.code(404).send({ error: { code: 'EXECUTION_NOT_FOUND', message: error.message } });
  }
  if (error instanceof ReplayManifestMissingError) {
    return reply.code(410).send({ error: { code: 'MANIFEST_GONE', message: error.message, manifestHash: error.manifestHash } });
  }
  if (error instanceof ReplayBusyError) {
    return reply.code(409).send({ error: { code: 'REPLAY_BUSY', message: error.message } });
  }
  const refused = sendRunRefused(reply, error);
  if (refused) return refused;
  if (error instanceof ServerStoppingError) return sendServerStopping(reply, error);
  throw error;
}

/** The replay as `POST /api/executions/:id/replay` has always answered it, once its run recorded it. */
function replayBody(view: ReplayRunView & { result: NonNullable<ReplayRunView['result']> }): Record<string, unknown> {
  const { replayExecutionId, original, replayed, diff, outcome } = view.result;
  return { replayExecutionId, replayOf: view.originalExecutionId, outcome, original, replayed, diff, executionJobId: view.run.executionId };
}

/**
 * Registers the execution HTTP routes on the Fastify app: listing and reading
 * execution records, starting a manifest run (`POST /api/executions`) and
 * following it after the request (`GET /api/executions/:id/run`,
 * `GET /api/executions/latest-run`, `POST /api/executions/:id/cancel`, the
 * event stream), and replaying an execution (`POST /api/executions/:id/replay`,
 * `GET /api/executions/:id/replays/latest`, the replay history).
 */
export function registerExecutionRoutes(
  app: FastifyInstance,
  deps: {
    executionRepo: ExecutionRepo;
    executionService: ExecutionService;
    replayService: ExecutionReplayService;
    /** Follows and cancels runs after the request that started them. */
    manifestRuns: ManifestRunService;
    sseHub?: SseHub;
    evidence?: EvidenceRecorder;
    /** The runs' stored events and jobs; with them, run streams work from any server and can resume. */
    runs?: {
      events: RunEventReader;
      find(organizationId: string, id: string): ExecutionJob | null;
    };
  },
) {
  app.get('/api/executions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListExecutionsQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityVersionId, page, pageSize } = parsed.data;
    if (capabilityVersionId) return reply.send(deps.executionRepo.findByVersionIdInOrg(capabilityVersionId, organizationId, { page, pageSize }));
    return reply.send(deps.executionRepo.findManyInOrg(organizationId, { page, pageSize }));
  });

  app.get('/api/executions/:id', async (request, reply) => {
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    const { id } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const item = deps.executionRepo.findByIdInOrg(id, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.send(item);
  });

  /**
   * Stream a manifest run's events as Server-Sent Events, from the start or,
   * with `Last-Event-ID`, after the last event the client saw. Works whichever
   * server runs the job, and ends after the run's last event. Another
   * organization's run reads as missing.
   */
  app.get('/api/executions/:id/events', async (request, reply) => {
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    const { id } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const runs = deps.runs;
    const job = runs?.find(organizationId, id);
    if (!runs || !deps.sseHub || !job || job.kind !== 'manifest-run') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }

    // The stream owns the raw response; Fastify must not write a second one.
    reply.hijack();
    const streamer: ExecutionSseStreamer = new ExecutionSseStreamer(reply, deps.sseHub, organizationId, id, {
      reader: runs.events,
      after: lastEventIdOf(request.headers['last-event-id']),
      isRunOver: () => {
        const current = runs.find(organizationId, id);
        return current === null || isTerminalExecutionState(current.state);
      },
      onDone: () => streamer.close(),
    });
    reply.raw.once('close', () => streamer.close());
    streamer.open();
  });

  app.post('/api/executions', async (request, reply) => {
    const parsed = parseBody(reply, ExecuteManifestSchema, request.body);
    if (!parsed.ok) return;
    const { manifestHash, inputs, environment, traceId, preview } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;

    const executionId = crypto.randomUUID();
    const actorId = actingMemberId(request);
    // What a canary rule's segment may match of this request.
    const routing = canaryRequestContextOf({ organizationId, userId: actorId, environment, headers: request.headers });

    if (prefersRespondAsync(request)) {
      try {
        const started = await deps.executionService.start(manifestHash, organizationId, { executionId, inputs, environment, traceId, preview, actorId, routing });
        if (started.kind === 'manifest-not-found') throw new NotFoundError('manifest', manifestHash);
        if (started.kind === 'no-active-release') return reply.code(404).send({ error: { code: 'NO_ACTIVE_RELEASE', message: 'No active release for manifest' } });
        return reply.code(202).header('location', `/api/executions/${executionId}/run`).send(deps.manifestRuns.viewOf(started.job));
      } catch (err) {
        const refused = sendRunRefused(reply, err);
        if (refused) return refused;
        throw err;
      }
    }

    // Streaming mode: when the client opts into SSE, set up a
    // streamer before the executor runs so early events aren't
    // missed. Buffered mode (default) returns the same JSON shape
    // as before.
    const accept = request.headers['accept'] ?? '';
    const wantsStream = typeof accept === 'string' && accept.includes('text/event-stream');
    const streamer =
      wantsStream && deps.sseHub
        ? new ExecutionSseStreamer(reply, deps.sseHub, organizationId, executionId, deps.runs ? { reader: deps.runs.events } : undefined)
        : null;
    if (streamer) {
      streamer.open();
      // Client disconnect — close the streamer so the hub listener
      // is released and the response is ended.
      reply.raw.once('close', () => streamer.close());
    }

    const signal = abortOnClientDisconnect(reply);
    let trace;
    try {
      const result = await deps.executionService.run(manifestHash, organizationId, {
        executionId,
        inputs,
        environment,
        traceId,
        preview,
        signal,
        actorId,
        routing,
      });
      await deps.evidence?.flush();
      if (result.kind === 'manifest-not-found') throw new NotFoundError('manifest', manifestHash);
      if (result.kind === 'no-active-release') {
        if (streamer) {
          streamer.sendDone();
          streamer.close();
          return reply;
        }
        return reply.code(404).send({ error: { code: 'NO_ACTIVE_RELEASE', message: 'No active release for manifest' } });
      }
      if (result.kind === 'cancelled') {
        // The caller disconnected; the run was cancelled and there is no one left to answer.
        if (streamer) {
          streamer.sendDone();
          streamer.close();
          return reply;
        }
        return reply.code(409).send({ error: { code: 'EXECUTION_CANCELLED', message: 'execution cancelled' } });
      }
      if (result.kind === 'paused') {
        // The run waits for a person; the caller follows it as a durable job.
        if (streamer) {
          streamer.sendDone();
          streamer.close();
          return reply;
        }
        return reply.code(202).send({ status: 'paused', executionJobId: result.executionJobId, reason: result.reason });
      }
      trace = result;
    } catch (err) {
      await deps.evidence?.flush();
      // SSE: don't let the global error handler try to write a 500
      // — the response stream is already open. A refused run says why
      // before the stream ends, as the 409 or 429 would have.
      if (streamer) {
        const refusal = runRefusalOf(err);
        if (refusal) streamer.sendRefusal(refusal.body);
        streamer.sendDone();
        streamer.close();
        return reply;
      }
      const refused = sendRunRefused(reply, err);
      if (refused) return refused;
      if (err instanceof ServerStoppingError) return sendServerStopping(reply, err);
      throw err;
    }
    if (streamer) {
      // Final summary frame so consumers don't need to also fetch
      // /api/executions/:id. Closes the streamer afterwards.
      streamer.sendDone();
      streamer.close();
      return reply;
    }

    return reply.send({ ...trace.trace, pickedReleaseId: trace.pickedReleaseId, preview: preview && trace.pickedReleaseId === null });
  });

  registerRouteDoc({
    method: 'post', path: '/api/executions', tags: ['executions'], body: ExecuteManifestSchema,
    summary: 'Run a manifest as a durable job. Answers with the trace when it ends (leaving cancels it), streams its events under Accept: text/event-stream (a refused run sends an error event, run_refused, naming why, before done), or answers at once with the run (202) under Prefer: respond-async',
  });

  /** The newest run of a manifest the caller started, replays aside, so a reopened editor picks it up. */
  app.get('/api/executions/latest-run', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseQuery(reply, LatestRunQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send({ run: deps.manifestRuns.latestOf(member.orgId, member.userId, parsed.data.manifestHash) });
  });
  registerRouteDoc({
    method: 'get', path: '/api/executions/latest-run', tags: ['executions'], query: LatestRunQuerySchema,
    summary: 'The newest run of a manifest the caller started, running or ended, replays aside; null when they started none',
  });

  app.get('/api/executions/:id/run', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    return reply.send(deps.manifestRuns.find(member.orgId, parsed.data.id));
  });
  registerRouteDoc({
    method: 'get', path: '/api/executions/{id}/run', tags: ['executions'], params: ExecutionParamsSchema,
    summary: 'One manifest run: its state, the nodes it reached and, once it ended, its trace',
  });

  app.post('/api/executions/:id/cancel', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    try {
      return reply.send(deps.manifestRuns.cancel(member.orgId, parsed.data.id, { userId: member.userId, admin: member.role === 'admin' }));
    } catch (error) {
      if (error instanceof ManifestRunCancelForbiddenError) return reply.code(403).send({ error: { code: 'RUN_CANCEL_FORBIDDEN', message: error.message } });
      throw error;
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/executions/{id}/cancel', tags: ['executions'], params: ExecutionParamsSchema,
    summary: 'Cancel a manifest run or replay that has not ended, stopping its spending; for the person who started it or an admin',
  });

  /**
   * Time-travel debugging: re-run a past execution with the same manifest,
   * environment and inputs, as a durable manifest run. By default the caller
   * waits and gets the new execution linked to the original via `replay_of`
   * with a per-node diff (201); leaving cancels the replay. With
   * `Prefer: respond-async` it answers 202 at once with the replay to follow.
   *
   * Errors:
   *  - 404: original execution not found, or its manifest link is broken.
   *  - 409: original is pre-migration 049 and inputs were not captured, a replay of it is already running, or a precondition of its capability did not pass (PRECONDITION_FAILED).
   *  - 410: original's manifest is no longer in the CAS.
   *  - 429: the caller is at their daily quota, or the organization's queue is full.
   */
  app.post('/api/executions/:id/replay', async (request, reply) => {
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    const { id } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    if (!deps.executionRepo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({ error: { code: 'EXECUTION_NOT_FOUND', message: `execution ${id} not found` } });
    }
    try {
      const started = await deps.replayService.start(id, organizationId, actingMemberId(request));
      if (prefersRespondAsync(request)) return reply.code(202).header('location', `/api/executions/${id}/replays/latest`).send(started);
      const ended = await deps.replayService.waitForEnd(organizationId, id, started.run.executionId, abortOnClientDisconnect(reply));
      if (ended.result) return reply.code(201).send(replayBody({ ...ended, result: ended.result }));
      if (ended.run.state === 'paused') return reply.code(202).send(ended);
      if (ended.run.state === 'cancelled') {
        return reply.code(409).send({ error: { code: 'REPLAY_CANCELLED', message: 'the replay was cancelled', executionJobId: ended.run.executionId } });
      }
      request.log.error({ executionJobId: ended.run.executionId, state: ended.run.state, error: ended.run.error }, 'replay failed');
      return reply.code(500).send({ error: { code: 'REPLAY_FAILED', message: ended.run.error ?? `the replay ended ${ended.run.state}`, executionJobId: ended.run.executionId } });
    } catch (err) {
      return sendReplayError(reply, err);
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/executions/{id}/replay', tags: ['executions'], params: ExecutionParamsSchema,
    summary: 'Replay an execution on its manifest, inputs and environment, as a durable run. Answers 201 with the diff when it ends (leaving cancels it), or at once with the replay (202) under Prefer: respond-async',
  });

  app.get('/api/executions/:id/replays/latest', async (request, reply) => {
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    try {
      return reply.send({ replay: deps.replayService.latest(organizationId, parsed.data.id) });
    } catch (err) {
      return sendReplayError(reply, err);
    }
  });
  registerRouteDoc({
    method: 'get', path: '/api/executions/{id}/replays/latest', tags: ['executions'], params: ExecutionParamsSchema,
    summary: 'The newest replay of an execution, running or ended, with its run\'s progress and, once recorded, its diff; null when it was never replayed as a run',
  });

  /**
   * List the replay history for an execution. Returns every replay
   * attempt (success, divergence, failure) with its outcome and diff.
   */
  app.get('/api/executions/:id/replays', async (request, reply) => {
    const parsed = parseParams(reply, ExecutionParamsSchema, request.params);
    if (!parsed.ok) return;
    const { id } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    if (!deps.executionRepo.findByIdInOrg(id, organizationId)) {
      return reply.code(404).send({
        error: { code: 'EXECUTION_NOT_FOUND', message: `execution ${id} not found` },
      });
    }
    return reply.send({ items: deps.executionRepo.findReplaysByOriginal(id) });
  });
}

/** The sequence a client resumes after: its `Last-Event-ID`, or 0 (the start) when absent or not a sequence. */
function lastEventIdOf(header: string | string[] | undefined): number {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : 0;
}
