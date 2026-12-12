import type { AppConfig, Manifest } from '@promptsheon/shared';
import { Agent, type Model } from '@strands-agents/sdk';
import { invokeAgent, ModelRefusedError, ModelTruncatedError } from '../model-call.js';
import { z } from 'zod';
import { costCapRefusalOf, type SpendGate } from '../../hardening/cost-caps.js';
import { meteredModelFactory } from '../spend-gated-model.js';
import { extractText } from '../utils.js';
import { CompilerOutputError, CompilerUnavailableError } from './errors.js';

/** Longest system prompt the compiler accepts from the model. */
export const MAX_COMPILED_PROMPT_LENGTH = 50_000;

/** Strict on purpose: `{}` or extra keys mean the model ignored the protocol. */
const CompiledPromptSchema = z.strictObject({
  systemPrompt: z.string().trim().min(1).max(MAX_COMPILED_PROMPT_LENGTH),
});

const COMPILER_SYSTEM_PROMPT = `You are a reasoning compiler. Your job is to take a raw prompt and:
1. Analyze the prompt's intent and requirements
2. Add structured reasoning steps
3. Include error handling instructions
4. Add output format specifications
5. Optimize for clarity and correctness

Template variables written as {{name}} are filled in at runtime. Copy every one of them into the compiled prompt exactly as written.
Output a compiled prompt that is more reliable and consistent.`;

/** Matches `{{ name }}` template variables; capture group 1 is the trimmed name. */
const PLACEHOLDER_PATTERN = /\{\{\s*([^{}\s]+)\s*\}\}/g;

/** Matches a reply that is one markdown code fence wrapping the whole payload. */
const CODE_FENCE_PATTERN = /^\s*```[a-zA-Z]*\s*\n([\s\S]*?)\n?\s*```\s*$/;

/** Injectable collaborators of {@link ReasoningCompiler}. */
export interface CompilerDeps {
  /** Builds the compiler model for each call; defaults to the configured provider. */
  modelFactory?: () => Model;
  /** Caps and books the compiler's model spend; share the process-wide gate. */
  spend?: SpendGate;
}

/**
 * Who a compilation runs for, its model spend billed to `organizationId`; a
 * `signal` that aborts cancels the model call in flight, and `onSpent` is told
 * what each gated call cost.
 */
export interface CompileContext {
  organizationId?: string;
  signal?: AbortSignal;
  onSpent?: (costUsd: number) => void;
}

/** Ledger capability compiler spend is booked under. */
export const COMPILER_CAPABILITY = 'compiler';

/**
 * Rewrites a manifest's system prompt with an LLM and checks the result.
 *
 * Failures are typed: {@link CompilerOutputError} when the model's answer is
 * unusable, {@link CompilerUnavailableError} when the model cannot be called,
 * and `CostCapExceededError` when the cost caps refuse the call.
 */
export class ReasoningCompiler {
  private readonly config: AppConfig;
  private readonly deps: CompilerDeps;

  constructor(config: AppConfig, deps: CompilerDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  /**
   * Compile the manifest's system prompt. The user template is never
   * touched, and every `{{placeholder}}` of the source prompt must survive.
   *
   * @throws CompilerOutputError when the model reply is invalid JSON, has the
   *   wrong shape, or drops a template variable.
   * @throws CompilerUnavailableError when the model call fails.
   * @throws CostCapExceededError when the cost caps refuse the model call.
   */
  async compile(
    manifest: Manifest,
    options: { capabilityContext?: string; constraints?: string[] } & CompileContext = {},
  ): Promise<Manifest> {
    const prompt = `# Raw System Prompt
${manifest.prompt.systemPrompt}

# Capability Context
${options.capabilityContext ?? 'None'}

# Constraints
${options.constraints?.join('\n') ?? 'None'}

# Task
Compile this prompt following the reasoning compiler SOP.
Reply with only a JSON object of the form {"systemPrompt": "<the compiled prompt>"} and nothing else.`;

    const text = await this.ask(prompt, options);
    const compiled = parseCompiledPrompt(text);
    assertPlaceholdersPreserved(manifest.prompt.systemPrompt, compiled.systemPrompt);

    return {
      ...manifest,
      prompt: {
        systemPrompt: compiled.systemPrompt,
        userTemplate: manifest.prompt.userTemplate,
      },
    };
  }

  /**
   * Recover the original user-facing prompt from a compiled manifest.
   *
   * @throws CompilerOutputError when the reply is empty or drops a template variable.
   * @throws CompilerUnavailableError when the model call fails.
   * @throws CostCapExceededError when the cost caps refuse the model call.
   */
  async decompile(compiledManifest: Manifest, context: CompileContext = {}): Promise<string> {
    const prompt = `# Compiled Prompt
${compiledManifest.prompt.systemPrompt}

# Task
Extract the original user-facing prompt from this compiled prompt.
Output just the prompt text, no JSON.`;

    const original = (await this.ask(prompt, context)).trim();
    if (original === '') throw new CompilerOutputError('compiler returned an empty prompt');
    assertPlaceholdersPreserved(compiledManifest.prompt.systemPrompt, original);
    return original;
  }

  /**
   * One isolated model call: a fresh agent per call so no history carries over.
   * A call `context.signal` cancels throws the signal's reason, never a
   * compiler error, so a cancelled compile is not mistaken for a bad answer.
   */
  private async ask(prompt: string, context: CompileContext): Promise<string> {
    const model = meteredModelFactory({
      config: this.config,
      injected: this.deps.modelFactory,
      spend: this.deps.spend,
      scope: { orgId: context.organizationId, capabilityId: COMPILER_CAPABILITY },
      ...(context.onSpent ? { onSpent: context.onSpent } : {}),
    })();
    const agent = new Agent({ model, systemPrompt: COMPILER_SYSTEM_PROMPT, printer: false });
    try {
      const result = await invokeAgent(agent, prompt, { role: 'compiler', ...(context.signal ? { cancelSignal: context.signal } : {}) });
      context.signal?.throwIfAborted();
      return extractText(result);
    } catch (error) {
      context.signal?.throwIfAborted();
      const refusal = costCapRefusalOf(error);
      if (refusal) throw refusal;
      // A reply cut off at max_tokens (e.g. adaptive thinking used the budget)
      // is a bad answer from a reachable model, not an outage.
      if (error instanceof ModelTruncatedError) {
        throw new CompilerOutputError('compiler reply was truncated at the token limit', { cause: error });
      }
      // A refusal is an answer from a reachable model that cannot be used as a prompt.
      if (error instanceof ModelRefusedError) throw new CompilerOutputError(error.message, { cause: error });
      throw new CompilerUnavailableError('compiler model call failed', { cause: error });
    }
  }
}

/**
 * Reads the compiler model's reply: one JSON object `{"systemPrompt": string}`,
 * optionally inside a ```json fence. Anything else is model output the
 * compiler must not use.
 *
 * @throws CompilerOutputError when the reply is not that object.
 */
export function parseCompiledPrompt(text: string): z.infer<typeof CompiledPromptSchema> {
  const fenced = CODE_FENCE_PATTERN.exec(text);
  const payload = (fenced?.[1] ?? text).trim();
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch (error) {
    throw new CompilerOutputError('compiler reply is not valid JSON', { cause: error });
  }
  const parsed = CompiledPromptSchema.safeParse(json);
  if (!parsed.success) {
    throw new CompilerOutputError('compiler reply does not match {"systemPrompt": string}', { cause: parsed.error });
  }
  return parsed.data;
}

function placeholdersOf(text: string): Set<string> {
  return new Set([...text.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1] ?? ''));
}

function assertPlaceholdersPreserved(source: string, result: string): void {
  const kept = placeholdersOf(result);
  const dropped = [...placeholdersOf(source)].filter((name) => !kept.has(name));
  if (dropped.length > 0) {
    throw new CompilerOutputError(`compiler dropped template variables: ${dropped.map((n) => `{{${n}}}`).join(', ')}`);
  }
}
