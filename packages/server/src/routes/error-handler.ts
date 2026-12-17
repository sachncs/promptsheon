import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DATABASE_BUSY_ERROR_CODE } from '@promptsheon/shared/http-retry';
import { UserQuotaExceededError, type ServerStoppingError } from '../application/durable-execution-service.js';
import { ExecutionQueueCapacityError } from '../repos/execution-job.js';
import { PreconditionFailedError } from '../application/precondition-gate.js';
import { SettingsMissingError } from '../application/capability-settings.js';
import { isDatabaseBusy } from '../db/busy.js';
import type { SpendAdmissionScopes } from '../hardening/spend-admissions.js';

const CLIENT_ERROR_STATUS = 400;
const SERVER_ERROR_STATUS = 500;
const MAX_ERROR_STATUS = 599;
/** Seconds a caller cut off by a shutdown should wait before retrying: about one restart. */
const SERVER_STOPPING_RETRY_AFTER_SECONDS = 5;
/** Status of a request refused because the database stayed locked past the busy timeout. */
const SERVICE_UNAVAILABLE_STATUS = 503;
/** Seconds a caller refused on a locked database should wait: writers hold the lock for far less. */
const DATABASE_BUSY_RETRY_AFTER_SECONDS = 1;

function isClientErrorStatus(status: number | undefined): status is number {
  return status !== undefined && status >= CLIENT_ERROR_STATUS && status < SERVER_ERROR_STATUS;
}

function isServerErrorStatus(status: number | undefined): status is number {
  return status !== undefined && status >= SERVER_ERROR_STATUS && status <= MAX_ERROR_STATUS;
}

/** What {@link registerErrorHandler} reads beyond the error itself. */
export interface ErrorHandlerOptions {
  /**
   * The server connection's count of changed rows, such as
   * `rowChangeCounter(db)`. Without it, a database-busy refusal never claims
   * that nothing was kept.
   */
  rowChanges?: () => number;
  /**
   * The scopes the spend gate counts its admitted model calls in. Without
   * them a database-busy refusal never claims that nothing was kept, since a
   * request may have paid for a model call before its write was refused.
   */
  spendAdmissions?: SpendAdmissionScopes;
}

/**
 * Installs the API's last-resort error handler, which maps an error no route
 * handled to the `{ error: { code, message } }` envelope. Errors that carry an
 * error status (4xx or 5xx) keep it; anything else, including a non-error
 * status such as 2xx or 3xx, is a 500. Only client (4xx) errors echo their
 * message: a server error's message can leak internals such as file paths,
 * hosts or SQL, so it is logged and withheld.
 *
 * A request whose statement found the database locked past the busy timeout
 * is a 503 `DATABASE_BUSY` with Retry-After. The statement's transaction
 * rolled back, but writes the request committed earlier, in separate
 * transactions, were kept, and a model call it made was paid for. So the
 * refusal says `nothingKept: true` only when the connection changed no row at
 * all while the request was in flight and the spend gate admitted no model
 * call for the request: a handler that writes in one transaction and calls no
 * model always qualifies. A row changed by the request's own earlier
 * transaction, or by another request or background job sharing the
 * connection meanwhile, makes it `nothingKept: false`; the two cannot be told
 * apart, so the answer errs towards not repeating a write. Model calls are
 * counted per request, including work the request started without awaiting.
 */
export function registerErrorHandler(app: FastifyInstance, options: ErrorHandlerOptions = {}): void {
  const { rowChanges, spendAdmissions } = options;
  const rowChangesAtStart = new WeakMap<FastifyRequest, number>();
  const admittedCalls = new WeakMap<FastifyRequest, () => number>();
  if (rowChanges) {
    app.addHook('onRequest', async (request) => {
      rowChangesAtStart.set(request, rowChanges());
    });
  }
  if (spendAdmissions) {
    // The rest of the request's lifecycle runs inside the scope `done` is called in.
    app.addHook('onRequest', (request, _reply, done) => {
      admittedCalls.set(request, spendAdmissions.track(done));
    });
  }
  const keptNothing = (request: FastifyRequest): boolean => {
    const atStart = rowChangesAtStart.get(request);
    const admitted = admittedCalls.get(request);
    return rowChanges !== undefined && atStart !== undefined && rowChanges() === atStart && admitted !== undefined && admitted() === 0;
  };
  // The requested path is not echoed back: a reflected URL is attacker-controlled text.
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } }));
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode;
    if (isDatabaseBusy(error)) {
      const nothingKept = keptNothing(request);
      app.log.warn({ code: error.code, nothingKept }, 'request refused: the database stayed locked past the busy timeout');
      return reply
        .code(SERVICE_UNAVAILABLE_STATUS)
        .header('retry-after', String(DATABASE_BUSY_RETRY_AFTER_SECONDS))
        .send({ error: { code: DATABASE_BUSY_ERROR_CODE, message: 'the database is busy; retry the request shortly', nothingKept } });
    }
    // Every entry point a precondition gates answers its refusal the same way, whichever route threw it.
    if (error instanceof PreconditionFailedError || error instanceof SettingsMissingError) return sendRunRefused(reply, error);
    if (error.name === 'NotFoundError') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
    }
    if (isClientErrorStatus(status)) {
      return reply.code(status).send({ error: { code: 'APP_ERROR', message: error.message } });
    }
    if (status === undefined && (error.message.includes('Validation') || error.message.includes('ZodError'))) {
      app.log.warn({ errorName: error.name, message: error.message }, 'request validation failed');
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    app.log.error(error);
    return reply
      .code(isServerErrorStatus(status) ? status : SERVER_ERROR_STATUS)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
}

/**
 * Answers the errors Fastify raises before routing, such as a URL that cannot
 * be decoded, with the error envelope. Pass it as the `frameworkErrors` option
 * when constructing the app: Fastify's own answer has a different shape and
 * repeats the malformed URL back to the caller.
 */
export function sendFrameworkError(error: FastifyError, _request: FastifyRequest, reply: FastifyReply): void {
  if (isClientErrorStatus(error.statusCode)) {
    void reply.code(error.statusCode).send({ error: { code: 'BAD_REQUEST', message: 'malformed request URL' } });
    return;
  }
  void reply.code(SERVER_ERROR_STATUS).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

/** Why a run was refused before it was queued: the status it is answered with and its error envelope's body. */
export interface RunRefusal {
  status: 409 | 429;
  body: { code: string; message: string } & Record<string, unknown>;
}

/**
 * The refusal `error` stands for, or null when it is not one: a job refused
 * because a precondition of its capability did not pass
 * (`PRECONDITION_FAILED`, naming it) or because its capability version was
 * built without a value for a setting (`SETTINGS_MISSING`, naming each) is a
 * 409; one refused for its starter's
 * daily quota (`USER_QUOTA_EXCEEDED`) or for the organization's full queue
 * (`QUEUE_CAPACITY_EXCEEDED`) a 429.
 */
export function runRefusalOf(error: unknown): RunRefusal | null {
  if (error instanceof PreconditionFailedError) return { status: 409, body: { ...error.refusal() } };
  if (error instanceof SettingsMissingError) return { status: 409, body: { code: 'SETTINGS_MISSING', message: error.message, settings: error.missing } };
  if (error instanceof UserQuotaExceededError) return { status: 429, body: { code: 'USER_QUOTA_EXCEEDED', message: error.message } };
  if (error instanceof ExecutionQueueCapacityError) return { status: 429, body: { code: 'QUEUE_CAPACITY_EXCEEDED', message: error.message } };
  return null;
}

/** Answers a refused run (see {@link runRefusalOf}) with its status and error envelope; any other error is not answered and null is returned. */
export function sendRunRefused(reply: FastifyReply, error: unknown): FastifyReply | null {
  const refusal = runRefusalOf(error);
  return refusal ? reply.code(refusal.status).send({ error: refusal.body }) : null;
}

/**
 * Answers a caller whose wait on a durable job was cut short because the
 * server is shutting down: 503 with Retry-After, and the job to follow, since
 * the job itself resumes on the next start.
 */
export function sendServerStopping(reply: FastifyReply, error: ServerStoppingError): FastifyReply {
  return reply
    .code(error.statusCode)
    .header('retry-after', String(SERVER_STOPPING_RETRY_AFTER_SECONDS))
    .send({ error: { code: 'SERVER_STOPPING', message: 'the server is restarting; the job resumes when it is back', jobId: error.jobId } });
}
