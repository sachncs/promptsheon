import { z } from 'zod';
import { ManifestSchema } from '@promptsheon/shared';
import type { ReasoningCompiler } from '../agents/compiler/compiler.js';
import { CompilerOutputError, CompilerUnavailableError } from '../agents/compiler/errors.js';
import { CurationFailedError, MAX_CURATION_DOCUMENT_CHARS, type KnowledgeCuratorAgent } from '../agents/knowledge/curator.js';
import { costCapRefusalOf } from '../hardening/cost-caps.js';
import { KnowledgeOntologyError, KnowledgePoisoningError } from './knowledge-service.js';
import type { ModelTaskFailure, ModelTaskRunner } from './model-task-service.js';

/** A compile request: the manifest whose system prompt is compiled, and what to compile it with. */
export const CompileRequestSchema = z.object({
  manifest: ManifestSchema,
  capabilityContext: z.string().optional(),
  constraints: z.array(z.string()).optional(),
});

/** A decompile request: the compiled manifest to recover the original prompt from. */
export const DecompileRequestSchema = z.object({
  manifest: ManifestSchema,
});

/** A curation request: the document to propose draft concepts from. */
export const CurationRequestSchema = z.object({
  title: z.string().trim().min(1).max(300),
  text: z.string().min(1).max(MAX_CURATION_DOCUMENT_CHARS),
  resource: z.string().trim().min(1).max(2_000).optional(),
}).strict();

/**
 * The failure a compiler error is answered with: a cost-cap refusal (402),
 * an unusable answer (422) or an unreachable model (503); null otherwise.
 */
export function compilerFailureOf(error: unknown): ModelTaskFailure | null {
  const refusal = costCapRefusalOf(error);
  if (refusal) return { status: refusal.statusCode, code: refusal.code, message: refusal.message };
  if (error instanceof CompilerOutputError) return { status: 422, code: 'COMPILER_OUTPUT_INVALID', message: error.message };
  if (error instanceof CompilerUnavailableError) return { status: 503, code: 'COMPILER_UNAVAILABLE', message: 'Compiler model is unavailable' };
  return null;
}

/**
 * The failure a curation error is answered with: a cost-cap refusal (402),
 * or a proposal that is unusable, breaks the ontology or carries poisoned
 * content (422); null otherwise.
 */
export function curationFailureOf(error: unknown): ModelTaskFailure | null {
  if (error instanceof KnowledgeOntologyError) return { status: 422, code: 'ONTOLOGY_INVALID', message: error.message, details: { issues: error.issues } };
  if (error instanceof KnowledgePoisoningError) return { status: 422, code: 'KNOWLEDGE_POISONED', message: error.message, details: { poisoned: error.poisoned } };
  const refusal = costCapRefusalOf(error);
  if (refusal) return { status: refusal.statusCode, code: refusal.code, message: refusal.message };
  if (error instanceof CurationFailedError) return { status: 422, code: 'CURATION_FAILED', message: error.message };
  return null;
}

/** Runs compile tasks: the manifest with its system prompt compiled. */
export function compileTask(compiler: Pick<ReasoningCompiler, 'compile'>): ModelTaskRunner {
  return {
    run: (organizationId, input, { signal, onSpent }) => {
      const request = CompileRequestSchema.parse(input);
      return compiler.compile(request.manifest, {
        ...(request.capabilityContext === undefined ? {} : { capabilityContext: request.capabilityContext }),
        ...(request.constraints === undefined ? {} : { constraints: request.constraints }),
        organizationId, signal, onSpent,
      });
    },
    failureOf: compilerFailureOf,
  };
}

/** Runs decompile tasks: `{ original }`, the prompt recovered from a compiled manifest. */
export function decompileTask(compiler: Pick<ReasoningCompiler, 'decompile'>): ModelTaskRunner {
  return {
    run: async (organizationId, input, { signal, onSpent }) => ({
      original: await compiler.decompile(DecompileRequestSchema.parse(input).manifest, { organizationId, signal, onSpent }),
    }),
    failureOf: compilerFailureOf,
  };
}

/** Runs curation tasks: the drafts proposed from a document, saved for review. */
export function curationTask(curator: Pick<KnowledgeCuratorAgent, 'curate'>): ModelTaskRunner {
  return {
    run: (organizationId, input, { signal, onSpent }) => {
      const { title, text, resource } = CurationRequestSchema.parse(input);
      return curator.curate(organizationId, { title, text, ...(resource === undefined ? {} : { resource }) }, { signal, onSpent });
    },
    failureOf: curationFailureOf,
  };
}
