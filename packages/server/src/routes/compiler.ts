import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ReasoningCompiler } from '../agents/compiler/compiler.js';
import type { ModelTaskService } from '../application/model-task-service.js';
import { CompileRequestSchema, compilerFailureOf, DecompileRequestSchema } from '../application/model-tasks.js';
import { registerRouteDoc } from '../openapi.js';
import { answerModelTask, sendModelTaskFailure } from './model-tasks.js';
import { parseBody } from './validate.js';

/** Organization a compiler request is billed to, when the caller has one. */
function organizationOf(request: FastifyRequest): { organizationId?: string } {
  const organizationId = request.orgContext?.orgId ?? request.agentOrgId;
  return organizationId === undefined ? {} : { organizationId };
}

/** Answer a compiler failure with its status and code; an unexpected error propagates. */
function sendCompilerError(reply: FastifyReply, error: unknown): FastifyReply {
  const failure = compilerFailureOf(error);
  if (!failure) throw error;
  reply.log.warn({ err: error, code: failure.code }, 'compiler call failed');
  return sendModelTaskFailure(reply, failure);
}

/**
 * Registers the compiler HTTP routes on the Fastify app: `POST
 * /api/compiler/compile` and `POST /api/compiler/decompile`, billed to the
 * caller's organization. A call the cost caps refuse answers 402, an
 * unusable answer 422 and an unreachable model 503.
 *
 * With `tasks`, as the server runs, each call is a durable model task: the
 * caller waits for its answer by default (leaving cancels it), or gets 202
 * with the task to follow under `Prefer: respond-async`. Without it, as in
 * tests of the compiler alone, `compiler` answers inside the request.
 */
export function registerCompilerRoutes(app: FastifyInstance, compiler: Pick<ReasoningCompiler, 'compile' | 'decompile'>, tasks?: ModelTaskService) {
  app.post('/api/compiler/compile', async (request, reply) => {
    const parsed = parseBody(reply, CompileRequestSchema, request.body);
    if (!parsed.ok) return;
    if (tasks) return answerModelTask(request, reply, tasks, 'compile', parsed.data);
    try {
      return reply.send(await compiler.compile(parsed.data.manifest, {
        ...(parsed.data.capabilityContext === undefined ? {} : { capabilityContext: parsed.data.capabilityContext }),
        ...(parsed.data.constraints === undefined ? {} : { constraints: parsed.data.constraints }),
        ...organizationOf(request),
      }));
    } catch (error) {
      return sendCompilerError(reply, error);
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/compiler/compile', tags: ['compiler'], body: CompileRequestSchema,
    summary: 'Compile a manifest\'s system prompt, as a durable model task. Answers with the compiled manifest when it ends (leaving cancels it), or at once with the task (202) under Prefer: respond-async',
  });

  app.post('/api/compiler/decompile', async (request, reply) => {
    const parsed = parseBody(reply, DecompileRequestSchema, request.body);
    if (!parsed.ok) return;
    if (tasks) return answerModelTask(request, reply, tasks, 'decompile', parsed.data);
    try {
      return reply.send({ original: await compiler.decompile(parsed.data.manifest, organizationOf(request)) });
    } catch (error) {
      return sendCompilerError(reply, error);
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/compiler/decompile', tags: ['compiler'], body: DecompileRequestSchema,
    summary: 'Recover the original prompt from a compiled manifest, as a durable model task. Answers with { original } when it ends (leaving cancels it), or at once with the task (202) under Prefer: respond-async',
  });
}
