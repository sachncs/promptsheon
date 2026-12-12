'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { agentMemoryApi, ApiError, type AgentMemory } from '@/lib/api';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import { ConfirmDialog } from '@/components/brand/confirm-dialog';
import { useToast } from '@/components/brand/toast';
import { Button } from '@/components/ui/button';
import { getErrorMessage } from '@/lib/errors';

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
 * until when it is kept, and whether later runs read it. Reading it and
 * removing a memory, after a confirmation, are for admins; a removed memory
 * is never read back by a run again.
 */
export function AgentMemories({ workspaceId, agentHash }: { workspaceId: string | undefined; agentHash: string }) {
  const queryKey = ['agent-memories', workspaceId, agentHash];
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [pendingRemoval, setPendingRemoval] = React.useState<AgentMemory | null>(null);
  const memories = useQuery({
    queryKey,
    queryFn: () => agentMemoryApi.list(workspaceId!, agentHash),
    enabled: Boolean(workspaceId),
    retry: false,
  });
  const remove = useMutation({
    mutationFn: (memory: AgentMemory) => agentMemoryApi.remove(workspaceId!, agentHash, memory.id),
    onSuccess: () => {
      setPendingRemoval(null);
      void queryClient.invalidateQueries({ queryKey });
      toast({ title: 'Memory removed', variant: 'success', description: 'Runs no longer read it back.' });
    },
    onError: (err) => toast({ title: 'Removing the memory failed', variant: 'destructive', description: getErrorMessage(err) }),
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
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    aria-label={`Remove the memory written by run ${memory.executionId.slice(0, 12)}`}
                    onClick={() => setPendingRemoval(memory)}
                  >
                    <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
                    Remove
                  </Button>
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
        Removing a memory is recorded in the audit log. See the <Link href="/app/evidence" className="text-brand underline underline-offset-2">evidence log</Link> for each <span className="font-mono">memory.written</span> decision.
      </p>
      <ConfirmDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setPendingRemoval(null);
        }}
        title="Remove this memory?"
        description={pendingRemoval
          ? `Runs stop reading back what run ${pendingRemoval.executionId.slice(0, 12)} wrote at once. Its content cannot be restored; the removal is recorded in the audit log.`
          : ''}
        confirmLabel="Remove memory"
        pending={remove.isPending}
        onConfirm={() => {
          if (pendingRemoval) remove.mutate(pendingRemoval);
        }}
      />
    </Surface>
  );
}
