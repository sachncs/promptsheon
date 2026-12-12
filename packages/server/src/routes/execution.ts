import { isTerminalExecutionState } from '@promptsheon/shared';
import type { ExecutionJob } from '../repos/execution-job.js';
import type { RunEventReader } from '../sse/streamer.js';
import { ExecutionQueueCapacityError } from '../repos/execution-job.js';
import { ServerStoppingError } from '../application/durable-execution-service.js';
import { sendServerStopping } from './error-handler.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ExecutionRepo } from '../repos/execution.js';
import {
  ExecutionReplayService,
  ReplayManifestMissingError,
  ReplayNotFoundError,
} from '../application/execution-replay-service.js';
import { ReplayInputsUnavailableError } from '../repos/execution.js';
import type { ExecutionService } from '../application/execution-service.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { NotFoundError } from '@promptsheon/shared';
import type { SseHub } from '../sse/hub.js';
import { ExecutionSseStreamer } from '../sse/streamer.js';
import { requireOrganizationId } from '../middleware/org-context.js';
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

/**
 * Returns a signal that aborts when the client goes away before the response
 * has been fully written. The request stream's `close` event cannot be used:
 * Node emits it as soon as the request body has been consumed, long before the
 * client disconnects, so it would either cancel every run or (once already
 * emitted) never cancel at all.
 */
function abortOnClientDisconnect(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const abortIfUnfinished = (): void => {
    if (!reply.raw.writableFinished && !controller.signal.aborted) controller.abort();
  };
  reply.raw.once('close', abortIfUnfinished);
  if (reply.raw.destroyed) abortIfUnfinished();
  return controller.signal;
}

/**
 * Registers the execution HTTP routes on the Fastify app. Serves `GET /api/executions`, `GET
 * /api/executions/:id`, `POST /api/executions`, `POST /api/executions/:id/replay` and 1 more.
 */
export function registerExecutionRoutes(
  app: FastifyInstance,
  deps: {
    executionRepo: ExecutionRepo;
    executionService: ExecutionService;
    replayService: ExecutionReplayService;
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
      // — the response stream is already open.
      if (streamer) {
        streamer.sendDone();
        streamer.close();
        return reply;
      }
      if (err instanceof ExecutionQueueCapacityError) {
        return reply.code(429).send({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: err.message } });
      }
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

  /**
   * Time-travel debugging: re-run a past execution with the same
   * manifest, model, environment, and inputs. Returns the new
   * execution linked to the original via `replay_of`, plus a per-node
   * diff summary so callers can see what changed.
   *
   * Errors:
   *  - 404: original execution not found, or its manifest link is broken.
   *  - 409: original is pre-migration 049 and inputs were not captured.
   *  - 410: original's manifest is no longer in the CAS.
   *  - 422: the original is replayed against a manifest that's now invalid.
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
      const result = await deps.replayService.replay(id, organizationId);
      return reply.code(201).send({
        replayExecutionId: result.replayed.id,
        replayOf: result.original.id,
        outcome: result.outcome,
        original: result.original,
        replayed: result.replayed,
        diff: result.diff,
      });
    } catch (err) {
      if (err instanceof ReplayInputsUnavailableError) {
        return reply.code(409).send({
          error: {
            code: 'REPLAY_INPUTS_UNAVAILABLE',
            message: err.message,
          },
        });
      }
      if (err instanceof ReplayNotFoundError) {
        return reply.code(404).send({
          error: { code: 'EXECUTION_NOT_FOUND', message: err.message },
        });
      }
      if (err instanceof ReplayManifestMissingError) {
        return reply.code(410).send({
          error: {
            code: 'MANIFEST_GONE',
            message: err.message,
            manifestHash: err.manifestHash,
          },
        });
      }
      throw err;
    }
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
