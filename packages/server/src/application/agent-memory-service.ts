import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentSpecification } from '@promptsheon/shared';
import { findEgressLeak } from '../agents/executor/tool-boundary.js';
import type { AgentMemory, AgentMemoryRepo, MemoryOwner, MemoryStatus, StoredAgentMemory } from '../repos/agent-memory.js';

/** Most memories of earlier runs one run reads. */
export const MEMORY_RECALL_LIMIT = 5;
/** Most memories one inspection of an agent returns. */
export const MEMORY_INSPECT_LIMIT = 200;

/**
 * A stored memory as a person inspects it. `intact`: its content still
 * matches the hash stored with it. `readBack`: a run of its owner would read
 * it now, being kept, unexpired and intact (and among the newest
 * {@link MEMORY_RECALL_LIMIT} of its owner, which is not checked here).
 */
export interface InspectedMemory extends StoredAgentMemory {
  intact: boolean;
  readBack: boolean;
}

/** What happened to a run's output when it was offered to memory. */
export type MemoryWriteOutcome =
  | { stored: true; status: MemoryStatus; outputHash: string }
  | { stored: false; reason: 'no-output' | 'secret' };

/** The parts of an executor trace memory reads; malformed results read as having no output. */
const RunOutputSchema = z.object({
  nodeResults: z.record(z.string(), z.object({
    status: z.string(),
    output: z.string(),
    tainted: z.boolean().optional(),
  })),
});

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * An agent's memory of its earlier runs, as its specification's
 * `memoryPolicy` asks: none, `session` (one caller's runs) or `persistent`
 * (every caller's runs), kept for `retentionSeconds` (0: until deleted).
 *
 * A memory is a completed run's output verbatim, stored with its hash and
 * run id, so it is always backed by the run it came from; one whose content
 * no longer matches its hash is never read back. Output that contains a
 * server secret is not stored. Output of a run that read flagged content is
 * stored quarantined and never read back.
 */
export class AgentMemoryService {
  constructor(
    private readonly repo: AgentMemoryRepo,
    private readonly secretMarkers: readonly string[],
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * The memory a run reads and writes, or undefined when it has none: the
   * agent keeps no memory, or keeps session memory and the run has no caller
   * for that memory to belong to.
   */
  ownerOf(specification: AgentSpecification, run: { organizationId: string; workspaceId: string; agentHash: string; actorId: string | null }): MemoryOwner | undefined {
    const mode = specification.memoryPolicy.mode;
    if (mode === 'none' || (mode === 'session' && !run.actorId)) return undefined;
    return { organizationId: run.organizationId, workspaceId: run.workspaceId, agentHash: run.agentHash, scope: mode, actorId: run.actorId };
  }

  /** The owner's memories for the next run, oldest first. */
  recall(owner: MemoryOwner): string[] {
    return this.repo.recall(owner, this.now().toISOString(), MEMORY_RECALL_LIMIT)
      .filter((memory) => sha256(memory.content) === memory.outputHash)
      .map((memory) => memory.content);
  }

  /** Every memory an agent version holds in a workspace of the organization, newest first. */
  inspect(organizationId: string, workspaceId: string, agentHash: string): InspectedMemory[] {
    const now = this.now().toISOString();
    return this.repo.listForAgentInOrg(organizationId, workspaceId, agentHash, MEMORY_INSPECT_LIMIT).map((memory) => {
      const intact = sha256(memory.content) === memory.outputHash;
      const live = memory.expiresAt === null || memory.expiresAt > now;
      return { ...memory, intact, readBack: intact && live && memory.status === 'kept' };
    });
  }

  /**
   * Removes one memory of an agent version in a workspace of the
   * organization, so no run reads it back again. Returns what it held, or
   * null when the agent holds no such memory there.
   */
  remove(organizationId: string, workspaceId: string, agentHash: string, memoryId: string): AgentMemory | null {
    return this.repo.removeForAgentInOrg(organizationId, workspaceId, agentHash, memoryId);
  }

  /** Offers a completed run's output to the owner's memory. */
  remember(owner: MemoryOwner, executionId: string, result: unknown, retentionSeconds: number): MemoryWriteOutcome {
    const parsed = RunOutputSchema.safeParse(result);
    const completed = parsed.success ? Object.values(parsed.data.nodeResults).filter((node) => node.status === 'completed' && node.output !== '') : [];
    if (completed.length === 0) return { stored: false, reason: 'no-output' };
    const content = completed.map((node) => node.output).join('\n\n');
    if (findEgressLeak({ content }, '', this.secretMarkers) === 'canary') return { stored: false, reason: 'secret' };
    const status: MemoryStatus = completed.some((node) => node.tainted === true) ? 'quarantined' : 'kept';
    const createdAt = this.now();
    const outputHash = sha256(content);
    this.repo.store(owner, {
      executionId,
      content,
      outputHash,
      status,
      createdAt: createdAt.toISOString(),
      expiresAt: retentionSeconds > 0 ? new Date(createdAt.getTime() + retentionSeconds * 1000).toISOString() : null,
    });
    return { stored: true, status, outputHash };
  }
}
