import { z } from 'zod';
import type { AppConfig, CasStore, Manifest, MutationProposal } from '@promptsheon/shared';
import { Agent, DefaultModelRetryStrategy, ExponentialBackoff } from '@strands-agents/sdk';
import { createModel } from '../model.js';
import { extractText } from '../utils.js';
import { ManifestGraphExecutor, validateDag } from '../executor/index.js';
import { SseHub } from '../../sse/hub.js';
import { StrandsEvaluatorAdapter } from '../evaluation/evaluator-adapter.js';
import { EvalSuiteRunner } from '../evaluation/suite-runner.js';
import { EvaluatorRegistry, EVALUATOR_NAMES } from '../evaluation/registry.js';
import type { EvaluatorName } from '../evaluation/registry.js';
import type { TraceRepo } from '../../repos/trace.js';
import type { MutationProposalRepo } from '../../repos/mutation-proposal.js';
import type { DatasetRepo } from '../../repos/dataset.js';
import type { EvaluationAgent } from '../evaluation/evaluation.js';
import type { GoalEvolutionRepo } from '../../repos/goal-evolution.js';

const MAX_DATASET_CASES = 100;

export interface EvolutionSnapshot {
  iteration: number;
  manifestHash: string;
  manifest: Manifest;
  score: number;
  timestamp: string;
}

export interface EvolutionOptions {
  maxIterations: number;
  cooldownMs: number;
  costBudget: number;
  /** Production requests use proposal mode so a candidate cannot activate silently. */
  approvalMode?: 'direct' | 'proposal';
  organizationId?: string;
}

export interface IterationRecord {
  iteration: number;
  score: number;
  cost: number;
  nodeId?: string;
  snapshotId?: string;
  proposalId?: string;
  revised: boolean;
  timestamp: string;
}

export interface EvolutionSnapshot {
  iteration: number;
  manifestHash: string;
  manifest: Manifest;
  score: number;
  timestamp: string;
}

/** Raised when the configured scorer cannot produce a score for a run. */
export class ScoringUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`scoring unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ScoringUnavailableError';
  }
}

export interface EvolutionResult {
  passed: boolean;
  manifestHash: string;
  bestScore: number;
  bestManifestHash: string;
  iterations: number;
  totalCost: number;
  history: IterationRecord[];
  error?: string;
  pendingApproval?: boolean;
  proposals?: MutationProposal[];
}

const RevisionSchema = z.object({
  revisedSubManifest: z.object({
    systemPrompt: z.string().min(1).describe('Revised system prompt for the weakest sub-capability'),
  }).passthrough(),
  changes: z.array(z.string()).describe('Human-readable list of changes made'),
  reasoning: z.string().describe('Why these changes should help achieve the goal'),
});

type Revision = z.infer<typeof RevisionSchema>;

/**
 * GoalBasedEvolutionAgent — iterative loop that runs the Manifest DAG,
 * evaluates it against the eval suite, and revises the weakest node until
 * passThreshold is met.
 *
 * Iteration loop:
 * 1. Execute manifest via ManifestGraphExecutor
 * 2. Run eval suite via injected evaluator (LLM-judge)
 * 3. If score >= passThreshold, return success
 * 4. Else: identify weakest node, generate revised sub-manifest via
 *    Strands structured output (RevisionSchema)
 * 5. Save snapshot for rollback
 * 6. Apply revision, re-execute, repeat
 *
 * Hard caps (per options): maxIterations, cooldownMs, costBudget
 */
export class GoalBasedEvolutionAgent {
  private revisionAgent: Agent;
  private state = new Map<string, GoalEvolutionState>();
  private evaluatorRegistry: EvaluatorRegistry;

  constructor(
    private deps: {
      config: AppConfig;
      hub: SseHub;
      executor: ManifestGraphExecutor;
      cas: CasStore;
      traceRepo?: TraceRepo;
      mutationProposalRepo?: MutationProposalRepo;
      datasetRepo?: DatasetRepo;
      evaluationAgent?: EvaluationAgent;
      goalEvolutionRepo?: GoalEvolutionRepo;
    },
  ) {
    this.revisionAgent = new Agent({
      id: 'goalRevisioner',
      model: createModel(deps.config),
      systemPrompt: `You are a Manifest Revision agent. Your job is to improve a single sub-capability's system prompt based on evaluation results.

Given:
- The current sub-manifest (system prompt, model, tools, guardrails)
- The parent goal + acceptance criteria
- Recent eval results (node-level scores)
- Failure cases (inputs + expected outputs + actual outputs)

You produce a JSON object matching the schema:
- revisedSubManifest.systemPrompt: the new prompt
- changes: list of changes you made
- reasoning: why this should achieve the goal

Be conservative: small targeted edits, preserve what works.`,
      structuredOutputSchema: RevisionSchema,
      retryStrategy: new DefaultModelRetryStrategy({
        maxAttempts: 3,
        backoff: new ExponentialBackoff({ baseMs: 1000, maxMs: 10000 }),
      }),
    });
    this.evaluatorRegistry = new EvaluatorRegistry(deps.config);
  }

  async evolve(manifestHash: string, manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult> {
    const validation = validateDag(manifest);
    if (!validation.valid) {
      return {
        passed: false,
        manifestHash,
        bestScore: 0,
        bestManifestHash: manifestHash,
        iterations: 0,
        totalCost: 0,
        history: [],
        error: `invalid DAG: ${validation.errors.join('; ')}`,
      };
    }

    let currentManifest: Manifest = manifest;
    let currentHash = manifestHash;
    let bestManifest: Manifest = currentManifest;
    let bestManifestHash = currentHash;
    let bestScore = 0;
    let totalCost = 0;
    let lastError: string | undefined;
    const history: IterationRecord[] = [];
    const proposals: MutationProposal[] = [];
    const snapshots = new Map<number, EvolutionSnapshot>();
    snapshots.set(0, {
      iteration: 0,
      manifestHash: currentHash,
      manifest: currentManifest,
      score: 0,
      timestamp: new Date().toISOString(),
    });

    const executionIdBase = `evol-${Date.now()}`;

    for (let i = 0; i < options.maxIterations; i++) {
      if (totalCost >= options.costBudget) {
        lastError = `cost budget ${options.costBudget} exceeded`;
        break;
      }

      this.deps.hub.broadcast({
        type: 'status',
        data: { kind: 'evolution_iteration', iteration: i + 1, manifestHash: currentHash },
        timestamp: new Date().toISOString(),
      });

      const executionId = `${executionIdBase}-${i + 1}`;
      const traceRun = this.deps.traceRepo?.startRun({
        organizationId: options.organizationId ?? 'unscoped',
        name: `evolution:${executionId}`,
        environment: 'dev',
        model: currentManifest.model?.modelId ?? null,
        attributes: { manifestHash: currentHash, route: 'goal-evolution', executionId },
      });
      let trace;
      try {
        trace = await this.deps.executor.execute(currentHash, currentManifest, {
          executionId,
          inputs: {},
          environment: 'dev',
          ...(traceRun ? { traceRunId: traceRun.id } : {}),
        });
        if (traceRun) this.deps.traceRepo?.finalize(traceRun.id, trace.status === 'completed' ? 'success' : 'error', { tokens: trace.totalTokens, costUsd: trace.totalCost });
      } catch (error) {
        if (traceRun) this.deps.traceRepo?.finalize(traceRun.id, 'error');
        throw error;
      }

      const iterCost = trace.totalCost;
      totalCost += iterCost;

      let score: number;
      try {
        score = await this.scoreAgainstGoal(trace, currentManifest, options.organizationId, currentHash, executionId);
      } catch (error) {
        // Without a trustworthy score there is nothing to evolve against;
        // stop rather than spend on revisions judged by nothing.
        lastError = (error as Error).message;
        break;
      }
      const passed = score >= currentManifest.evaluation.passThreshold;

      history.push({
        iteration: i + 1,
        score,
        cost: iterCost,
        timestamp: new Date().toISOString(),
        revised: false,
      });
      snapshots.set(i + 1, {
        iteration: i + 1,
        manifestHash: currentHash,
        manifest: currentManifest,
        score,
        timestamp: new Date().toISOString(),
      });

      if (passed) {
        this.deps.hub.broadcast({
          type: 'status',
          data: { kind: 'evolution_passed', iteration: i + 1, score },
          timestamp: new Date().toISOString(),
        });
        this.saveState(manifestHash, {
          currentHash,
          bestHash: currentHash,
          bestScore: score,
          iteration: i + 1,
          history: [{ iteration: i + 1, score, manifestHash: currentHash, at: new Date().toISOString() }],
          totalCost: 0,
          snapshots: [
            {
              iteration: i + 1,
              manifestHash: currentHash,
              manifest: currentManifest,
              score,
              timestamp: new Date().toISOString(),
            },
          ],
        });
        return {
          passed: true,
          manifestHash: currentHash,
          bestScore: score,
          bestManifestHash: currentHash,
          iterations: i + 1,
          totalCost,
          history,
        };
      }

      if (score > bestScore) {
        bestScore = score;
        bestManifest = currentManifest;
        bestManifestHash = currentHash;
      }

      const weakest = this.findWeakestNode(trace);
      if (!weakest) {
        lastError = 'no weakest node identified';
        break;
      }

      history[history.length - 1].nodeId = weakest;

      try {
        const revised = await this.reviseNode(currentManifest, weakest, score);
        const nextManifest: Manifest = this.applyRevision(currentManifest, weakest, revised);
        const candidateHash = await this.persistManifest(nextManifest, currentHash, manifestHash);
        if (options.approvalMode === 'proposal') {
          if (!this.deps.mutationProposalRepo || !options.organizationId) {
            throw new Error('proposal mode requires mutation proposal storage and organization context');
          }
          const candidateExecutionId = `${executionId}-candidate`;
          const candidateTraceRun = this.deps.traceRepo?.startRun({
            organizationId: options.organizationId,
            name: `evolution:${candidateExecutionId}`,
            environment: 'dev',
            model: nextManifest.model?.modelId ?? null,
            attributes: { manifestHash: candidateHash, route: 'goal-evolution', executionId: candidateExecutionId, phase: 'candidate' },
          });
          let candidateTrace;
          try {
            candidateTrace = await this.deps.executor.execute(candidateHash, nextManifest, {
              executionId: candidateExecutionId,
              inputs: {},
              environment: 'dev',
              ...(candidateTraceRun ? { traceRunId: candidateTraceRun.id } : {}),
            });
            if (candidateTraceRun) {
              this.deps.traceRepo?.finalize(candidateTraceRun.id, candidateTrace.status === 'completed' ? 'success' : 'error', {
                tokens: candidateTrace.totalTokens,
                costUsd: candidateTrace.totalCost,
              });
            }
          } catch (error) {
            if (candidateTraceRun) this.deps.traceRepo?.finalize(candidateTraceRun.id, 'error');
            throw error;
          }
          const candidateScore = await this.scoreAgainstGoal(candidateTrace, nextManifest, options.organizationId, candidateHash, candidateExecutionId);
          const createdProposal = this.deps.mutationProposalRepo.create({
            organizationId: options.organizationId,
            sourceHash: currentHash,
            candidateHash,
            mutationKind: 'prompt',
            changes: {
              nodeId: weakest,
              before: currentManifest.nodes.find((node) => node.id === weakest)?.manifest.prompt.systemPrompt ?? '',
              after: nextManifest.nodes.find((node) => node.id === weakest)?.manifest.prompt.systemPrompt ?? '',
              revision: revised.changes,
              evaluation: {
                baselineScore: score,
                candidateScore,
                candidateExecutionId,
              },
            },
            rationale: revised.reasoning,
            expectedOutcome: `Improve the goal score from ${score.toFixed(2)} to ${candidateScore.toFixed(2)} toward ${currentManifest.evaluation.passThreshold.toFixed(2)}.`,
            authorType: this.deps.config.llm.defaultProvider === 'simulated' ? 'simulator' : 'system',
            authorId: this.deps.config.llm.defaultProvider === 'simulated' ? 'local-simulator' : 'goal-evolver',
            risk: 'medium',
            confidence: Math.max(0, Math.min(1, score)),
            ...(candidateTraceRun ? { evaluationRunId: candidateTraceRun.id } : {}),
          });
          const proposal = this.deps.mutationProposalRepo.recordEvaluation({
            id: createdProposal.id,
            organizationId: options.organizationId,
            baselineScore: score,
            candidateScore,
            passThreshold: currentManifest.evaluation.passThreshold,
            ...(candidateTraceRun ? { evaluationRunId: candidateTraceRun.id } : {}),
          }) ?? createdProposal;
          proposals.push(proposal);
          history[history.length - 1].proposalId = proposal.id;
          history[history.length - 1].snapshotId = candidateHash;
          break;
        }
        currentManifest = nextManifest;
        currentHash = candidateHash;
        history[history.length - 1].revised = true;
        history[history.length - 1].snapshotId = `${currentHash}`;
      } catch (e) {
        lastError = `revision failed: ${(e as Error).message}`;
        const prev = snapshots.get(i);
        if (prev) {
          currentManifest = prev.manifest;
          currentHash = prev.manifestHash;
        }
        break;
      }

      if (options.cooldownMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.cooldownMs));
      }
    }

    this.saveState(manifestHash, {
      currentHash,
      bestHash: bestManifestHash,
      bestScore,
      iteration: history.length,
      history: history.map((h) => ({
        iteration: h.iteration,
        score: h.score,
        manifestHash: h.revised ? currentHash : currentHash,
        at: h.timestamp,
      })),
      bestManifest: bestManifest ?? undefined,
      totalCost,
      snapshots: Array.from(snapshots.values()).slice(-50),
    });
    return {
      passed: false,
      manifestHash: currentHash,
      bestScore,
      bestManifestHash,
      iterations: history.length,
      totalCost,
      history,
      error: lastError,
      pendingApproval: proposals.length > 0,
      proposals,
    };
  }

  private async scoreAgainstGoal(
    trace: { nodeResults: Record<string, { output: string; status: string }> },
    manifest: Manifest,
    organizationId?: string,
    manifestHash?: string,
    executionId?: string,
  ): Promise<number> {
    const datasetScore = await this.scoreAgainstDatasets(manifest, organizationId, manifestHash, executionId);
    if (datasetScore !== null) return datasetScore;

    const nodeOutputs = Object.values(trace.nodeResults)
      .map((n) => n.output)
      .filter((o) => o && o.length > 0);
    if (nodeOutputs.length === 0) return 0;
    const actual = nodeOutputs.join('\n\n');
    const goal = this.resolveGoal(manifest);

    const declaredScorers = manifest.evaluation.scorers.filter((s): s is EvaluatorName =>
      EVALUATOR_NAMES.includes(s as EvaluatorName),
    );

    try {
      // Multi-scorer path: run every declared scorer and aggregate.
      if (declaredScorers.length > 1) {
        const runner = new EvalSuiteRunner(this.deps.config);
        const suiteResult = await runner.run(manifest, {
          actual,
          expected: goal,
          inputs: { goal },
        });
        return suiteResult.aggregateScore;
      }

      // Single-scorer path: use the resolved primary scorer.
      const scorerName = this.resolveScorerName(manifest);
      const adapter = new StrandsEvaluatorAdapter(this.deps.config, scorerName);
      const result = await adapter.score({
        actual,
        expected: goal,
        inputs: { goal },
        manifestHash: manifest.id,
      });
      return result.score;
    } catch (error) {
      // Fail closed: a judge outage must never be read as a passing score.
      throw new ScoringUnavailableError(error);
    }
  }

  private async scoreAgainstDatasets(
    manifest: Manifest,
    organizationId: string | undefined,
    manifestHash: string | undefined,
    executionId: string | undefined,
  ): Promise<number | null> {
    if (!organizationId || !manifestHash || !executionId || !this.deps.datasetRepo || !this.deps.evaluationAgent || manifest.evaluation.datasets.length === 0) {
      return null;
    }
    const scorer = manifest.evaluation.primaryScorer ?? manifest.evaluation.scorers[0] ?? 'deterministic';
    if (!this.deps.evaluationAgent.listEvaluators().includes(scorer)) {
      throw new Error(`unknown evaluation scorer: ${scorer}`);
    }
    const cases = [] as Array<{ id: string; inputs: string; expected: string }>;
    for (const datasetId of manifest.evaluation.datasets) {
      const dataset = this.deps.datasetRepo.findByIdInOrg(datasetId, organizationId);
      if (!dataset) throw new Error(`evaluation dataset not found: ${datasetId}`);
      const datasetCases = this.deps.datasetRepo.findCasesInOrg(datasetId, organizationId);
      if (!datasetCases || datasetCases.length === 0) throw new Error(`evaluation dataset has no cases: ${datasetId}`);
      cases.push(...datasetCases);
    }
    if (cases.length > MAX_DATASET_CASES) throw new Error(`evaluation dataset exceeds ${MAX_DATASET_CASES} cases`);

    let total = 0;
    for (const testCase of cases) {
      let inputs: Record<string, unknown>;
      let expected: unknown;
      try {
        const parsedInputs: unknown = JSON.parse(testCase.inputs);
        const parsedExpected: unknown = JSON.parse(testCase.expected);
        if (!parsedInputs || typeof parsedInputs !== 'object' || Array.isArray(parsedInputs)) throw new Error('inputs must be an object');
        inputs = parsedInputs as Record<string, unknown>;
        expected = parsedExpected;
      } catch (error) {
        throw new Error(`evaluation case ${testCase.id} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      const caseTrace = await this.deps.executor.execute(manifestHash, manifest, {
        executionId: `${executionId}-case-${testCase.id}`,
        inputs,
        environment: 'dev',
      });
      const actual = Object.values(caseTrace.nodeResults)
        .map((node) => node.output)
        .filter((output) => output.length > 0)
        .join('\n\n');
      const result = await this.deps.evaluationAgent.evaluate({
        actual,
        expected: JSON.stringify(expected),
        inputs,
        context: { manifestHash, datasetCaseId: testCase.id },
      }, scorer);
      if (!result) throw new Error(`evaluation scorer returned no result: ${scorer}`);
      total += result.score;
    }
    return total / cases.length;
  }

  private resolveScorerName(manifest: Manifest): EvaluatorName {
    const meta = manifest.metadata['primaryScorer'];
    if (typeof meta === 'string' && EVALUATOR_NAMES.includes(meta as EvaluatorName)) {
      return meta as EvaluatorName;
    }
    const declared = manifest.evaluation.scorers[0];
    if (typeof declared === 'string' && EVALUATOR_NAMES.includes(declared as EvaluatorName)) {
      return declared as EvaluatorName;
    }
    return 'goal-success-rate';
  }

  private resolveGoal(manifest: Manifest): string {
    const meta = manifest.metadata['goal'];
    if (typeof meta === 'string') return meta;
    return `passThreshold ${manifest.evaluation.passThreshold}`;
  }

  private findWeakestNode(trace: { nodeResults: Record<string, { latencyMs: number; status: string; error: string }> }): string | null {
    const candidates = Object.entries(trace.nodeResults)
      .filter(([, n]) => n.status === 'failed' || n.error)
      .sort((a, b) => b[1].latencyMs - a[1].latencyMs);
    if (candidates.length === 0) {
      const all = Object.keys(trace.nodeResults);
      return all[0] ?? null;
    }
    return candidates[0]?.[0] ?? null;
  }

  private async reviseNode(manifest: Manifest, nodeId: string, currentScore: number): Promise<Revision> {
    const node = manifest.nodes.find((n) => n.id === nodeId);
    if (!node) throw new Error(`node ${nodeId} not found`);

    if (this.reviseOverride) {
      return this.reviseOverride(manifest, nodeId, currentScore);
    }

    const prompt = `# Parent goal

${manifest.evaluation.passThreshold ? 'Goal score >= ' + manifest.evaluation.passThreshold.toString() : 'Goal: ' + (manifest.metadata['goal'] as string ?? 'achieve the user intent')}

# Sub-capability to revise

${node.id} (${node.name}): ${node.goal}

Current system prompt:
${node.manifest.prompt.systemPrompt}

# Current score: ${currentScore.toFixed(2)}

# Task

Produce a revised sub-manifest with an improved system prompt. Output JSON matching the schema.`;

    if (this.deps.config.llm.defaultProvider === 'simulated') {
      return {
        revisedSubManifest: {
          systemPrompt: `${node.manifest.prompt.systemPrompt}\n\nSimulation refinement: clarify the goal and preserve deterministic behaviour.`,
        },
        changes: ['Added a deterministic local-simulator refinement.'],
        reasoning: 'No provider call was made; this candidate is repeatable and credential-free for local development.',
      };
    }

    const result = await this.revisionAgent.invoke(prompt);
    const parsed: unknown = JSON.parse(extractText(result));
    return RevisionSchema.parse(parsed);
  }

  setReviseOverride(fn: (manifest: Manifest, nodeId: string, score: number) => Promise<Revision>): void {
    this.reviseOverride = fn;
  }

  private reviseOverride: ((manifest: Manifest, nodeId: string, score: number) => Promise<Revision>) | null = null;

  private applyRevision(manifest: Manifest, nodeId: string, revision: Revision): Manifest {
    return {
      ...manifest,
      nodes: manifest.nodes.map((n) =>
        n.id === nodeId
          ? {
              ...n,
              manifest: {
                ...n.manifest,
                prompt: {
                  ...n.manifest.prompt,
                  systemPrompt: revision.revisedSubManifest.systemPrompt,
                },
              },
            }
          : n,
      ),
      metadata: {
        ...manifest.metadata,
        lastRevision: {
          nodeId,
          changes: revision.changes,
          reasoning: revision.reasoning,
          at: new Date().toISOString(),
        },
      },
    };
  }

  private async persistManifest(manifest: Manifest, hash: string, _parentHash: string): Promise<string> {
    void hash;
    void _parentHash;
    return this.deps.cas.writeObject({
      type: 'blob',
      data: Buffer.from(JSON.stringify(manifest)),
    });
  }

  getState(key: string): GoalEvolutionState | undefined {
    const cached = this.state.get(key);
    if (cached) return cached;
    const persisted = this.deps.goalEvolutionRepo?.findByManifestHash(key);
    if (!persisted) return undefined;
    this.state.set(key, persisted.state);
    return persisted.state;
  }

  /** Returns the manifest at the start of a given iteration (0-indexed). */
  getSnapshot(iteration: number, currentManifest: Manifest, currentHash: string, score: number): EvolutionSnapshot {
    return { iteration, manifestHash: currentHash, manifest: currentManifest, score, timestamp: new Date().toISOString() };
  }

  /** Returns the current state for a given manifest hash, if any. */
  getCurrentState(hash: string): { currentHash: string; bestHash: string; bestScore: number; iteration: number } | undefined {
    const s = this.state.get(hash);
    if (!s) return undefined;
    return { currentHash: s.currentHash, bestHash: s.bestHash, bestScore: s.bestScore, iteration: s.iteration };
  }

  /** Return lightweight summaries directly from the agent-owned state. */
  listSummaries(): Array<{ manifestHash: string; bestScore: number; iterations: number; lastUpdated: string }> {
    const summaries = new Map(
      (this.deps.goalEvolutionRepo?.listSummaries() ?? []).map((summary) => [summary.manifestHash, summary]),
    );
    for (const [manifestHash, state] of this.state.entries()) {
      summaries.set(manifestHash, {
        manifestHash,
        bestScore: state.bestScore,
        iterations: state.iteration,
        lastUpdated: state.history.at(-1)?.at ?? new Date(0).toISOString(),
      });
    }
    return Array.from(summaries.values());
  }

  private saveState(manifestHash: string, state: GoalEvolutionState): void {
    this.state.set(manifestHash, state);
    this.deps.goalEvolutionRepo?.upsert(manifestHash, state);
  }
}

interface GoalEvolutionState {
  currentHash: string;
  bestHash: string;
  bestScore: number;
  iteration: number;
  /** Persisted iteration history so /api/goals/:hash drilldown
   *  has real data after a cycle. Updated atomically with state. */
  history: Array<{ iteration: number; score: number; manifestHash: string; at: string }>;
  /** Best-so-far snapshot (manifest + score). Persists alongside state. */
  bestManifest?: Manifest;
  /** Total $ spent by this goal's runs. */
  totalCost: number;
  /** Per-iteration snapshots (cap to last 50 to bound memory). */
  snapshots: EvolutionSnapshot[];
}
