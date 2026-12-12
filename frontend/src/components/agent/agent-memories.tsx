'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { agentMemoryApi, ApiError, type AgentMemory } from '@/lib/api';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';

const SCOPE_LABEL: Record<AgentMemory['scope'], string> = {
  session: 'Only runs for the same person read it',
  persistent: 'Every run of this revision reads it',
};

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Whether runs read a memory back, and if not, why not. */
function memoryState(memory: AgentMemory, now: number): { kind: StatusKind; label: string } {
  if (memory.readBack) return { kind: 'active', label: 'Read back by runs' };
  if (!memory.intact) return { kind: 'error', label: 'Changed since it was written: never read back' };
  if (memory.status === 'quarantined') return { kind: 'warning', label: 'Quarantined: its run read flagged content' };
  if (memory.expiresAt !== null && Date.parse(memory.expiresAt) <= now) return { kind: 'neutral', label: 'Expired' };
  return { kind: 'neutral', label: 'Not read back' };
}

/**
 * The memory inspector: what this agent revision remembers in a workspace,
 * newest first, each memory with the run and person that wrote it, when,
 * until when it is kept, and whether later runs read it. Reading it is for
 * admins; the server offers no way to remove a memory, so none is shown.
 */
export function AgentMemories({ workspaceId, agentHash }: { workspaceId: string | undefined; agentHash: string }) {
  const memories = useQuery({
    queryKey: ['agent-memories', workspaceId, agentHash],
    queryFn: () => agentMemoryApi.list(workspaceId!, agentHash),
    enabled: Boolean(workspaceId),
    retry: false,
  });
  const forbidden = memories.error instanceof ApiError && memories.error.status === 403;
  // As of when the data was read, so the render stays pure.
  const now = memories.dataUpdatedAt;

  return (
    <Surface>
      <SurfaceHeader
        title="Memory"
        description="What this revision remembers from earlier runs. A memory is a completed run's output, kept as its specification's memory policy says."
      />
      {forbidden ? <p className="text-sm text-text-muted">Only admins can read an agent&apos;s memories, since they hold what runs for other people produced.</p> : null}
      {memories.isError && !forbidden ? <QueryError message={memories.error} onRetry={() => void memories.refetch()} /> : null}
      {memories.isLoading ? <p className="text-sm text-text-muted" role="status">Loading memories…</p> : null}
      {memories.data?.length === 0 ? <p className="text-sm text-text-muted">This revision remembers nothing in this workspace yet.</p> : null}
      {memories.data && memories.data.length > 0 ? (
        <ul className="space-y-3" aria-label="Memories">
          {memories.data.map((memory) => {
            const state = memoryState(memory, now);
            return (
              <li key={memory.id} className="space-y-2 rounded-lg border border-border-subtle p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill kind={state.kind} label={state.label} />
                  <span className="text-text-muted">{SCOPE_LABEL[memory.scope]}</span>
                </div>
                <p className="text-xs text-text-muted">
                  Written {formatDate(memory.createdAt)} by run <span className="font-mono">{memory.executionId.slice(0, 12)}</span>
                  {memory.writerEmail ? <> for {memory.writerEmail}</> : memory.writerId ? <> for user <span className="font-mono">{memory.writerId}</span></> : ' (no person recorded)'}
                  {memory.expiresAt === null ? ', kept until deleted' : `, kept until ${formatDate(memory.expiresAt)}`}.
                </p>
                <pre tabIndex={0} className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 font-mono text-xs text-text-default">{memory.content}</pre>
              </li>
            );
          })}
        </ul>
      ) : null}
      <p className="mt-3 text-xs text-text-muted">
        Removing a memory is not supported yet. See the <Link href="/app/evidence" className="text-brand underline underline-offset-2">evidence log</Link> for each <span className="font-mono">memory.written</span> decision.
      </p>
    </Surface>
  );
}
