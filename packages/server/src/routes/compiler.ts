import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ManifestSchema } from '@promptsheon/shared';
import type { ReasoningCompiler } from '../agents/compiler/compiler.js';
import { CompilerOutputError, CompilerUnavailableError } from '../agents/compiler/errors.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { parseBody } from './validate.js';

const CompileSchema = z
  .object({
    manifest: ManifestSchema,
    capabilityContext: z.string().optional(),
    constraints: z.array(z.string()).optional(),
  });

const DecompileSchema = z.object({
  manifest: ManifestSchema,
});

/** Map typed compiler failures to the standard error shape; unknown errors propagate. */
function sendCompilerError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof CostCapExceededError) {
    reply.log.warn({ reason: error.reason }, 'compiler call refused by the cost caps');
    return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof CompilerOutputError) {
    reply.log.warn({ err: error }, 'compiler returned unusable output');
    return reply.code(422).send({ error: { code: 'COMPILER_OUTPUT_INVALID', message: error.message } });
  }
  if (error instanceof CompilerUnavailableError) {
    reply.log.error({ err: error }, 'compiler model unavailable');
    return reply.code(503).send({ error: { code: 'COMPILER_UNAVAILABLE', message: 'Compiler model is unavailable' } });
  }
  throw error;
}

/** Organization a compiler request is billed to, when the caller has one. */
function organizationOf(request: FastifyRequest): { organizationId?: string } {
  const organizationId = request.orgContext?.orgId ?? request.agentOrgId;
  return organizationId === undefined ? {} : { organizationId };
}

/**
 * Registers the compiler HTTP routes on the Fastify app. Serves `POST /api/compiler/compile`, `POST
 * /api/compiler/decompile`. Model spend is billed to the caller's organization; a call the cost
 * caps refuse answers 402.
 */
export function registerCompilerRoutes(app: FastifyInstance, compiler: ReasoningCompiler) {
  app.post('/api/compiler/compile', async (request, reply) => {
    const parsed = parseBody(reply, CompileSchema, request.body);
    if (!parsed.ok) return;
    try {
      const compiled = await compiler.compile(parsed.data.manifest, {
        capabilityContext: parsed.data.capabilityContext,
        constraints: parsed.data.constraints,
        ...organizationOf(request),
      });
      return reply.send(compiled);
    } catch (error) {
      return sendCompilerError(reply, error);
    }
  });

  app.post('/api/compiler/decompile', async (request, reply) => {
    const parsed = parseBody(reply, DecompileSchema, request.body);
    if (!parsed.ok) return;
    try {
      const original = await compiler.decompile(parsed.data.manifest, organizationOf(request));
      return reply.send({ original });
    } catch (error) {
      return sendCompilerError(reply, error);
    }
  });
}
