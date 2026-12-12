'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Compass, RotateCcw, Sparkles } from 'lucide-react';
import {
  compiledManifestOf, decompiledPromptOf, isJobActive, JOB_POLL_MS, modelTaskApi, type CompilerTaskName, type ModelTask,
} from '@/lib/background-runs-api';
import { useRequireSession } from '@/hooks/use-session';
import { BackgroundJobStatus } from '@/components/brand/background-job';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/brand/empty-state';
import { getErrorMessage } from '@/lib/errors';

type Mode = CompilerTaskName;

const COMPILER_TASKS: readonly CompilerTaskName[] = ['compile', 'decompile'];
const TASK_KEY = ['model-tasks', 'compiler'] as const;

/** What the compile or decompile is doing while it runs: the model calls it made so far. */
function activityOf(task: ModelTask): string {
  const { modelCalls, spentUsd } = task.progress;
  if (modelCalls === 0) return 'Waiting for the model';
  return `${modelCalls} model call${modelCalls === 1 ? '' : 's'} made, $${spentUsd.toFixed(4)} spent`;
}

/** The completed task's output as text, or null when it has none to show. */
function outputOf(task: ModelTask | null): string | null {
  if (task?.state !== 'completed') return null;
  return task.task === 'compile' ? JSON.stringify(compiledManifestOf(task), null, 2) : decompiledPromptOf(task);
}

/**
 * Compiles and decompiles run as server-side jobs: starting one answers at
 * once, the page polls it until it ends, and reopening the page shows the
 * newest one the person started, still going or ended, with a way to cancel it.
 */
export default function CompilerPage() {
  const session = useRequireSession();
  const queryClient = useQueryClient();
  const [chosenMode, setChosenMode] = useState<Mode | null>(null);
  const [input, setInput] = useState('');

  const latest = useQuery({
    queryKey: TASK_KEY,
    queryFn: () => modelTaskApi.latest(COMPILER_TASKS),
    refetchInterval: (query) => (isJobActive(query.state.data) ? JOB_POLL_MS : false),
  });
  const task = latest.data ?? null;
  const active = isJobActive(task);
  // A reopened page shows its newest task in the mode it ran in, until the person picks a mode.
  const mode: Mode = chosenMode ?? (task?.task === 'decompile' ? 'decompile' : 'compile');
  const shown = task !== null && task.task === mode ? task : null;

  const start = useMutation({
    mutationFn: async () => {
      let manifest: unknown;
      try {
        manifest = JSON.parse(input) as unknown;
      } catch {
        throw new Error('Input must be valid JSON.');
      }
      return mode === 'compile' ? modelTaskApi.compile(manifest) : modelTaskApi.decompile(manifest);
    },
    onSuccess: (started) => queryClient.setQueryData(TASK_KEY, started),
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => modelTaskApi.cancel(jobId),
    onSuccess: (cancelled) => queryClient.setQueryData(TASK_KEY, cancelled),
    // The task may have moved on (or ended) meanwhile; read it again either way.
    onSettled: () => queryClient.invalidateQueries({ queryKey: TASK_KEY }),
  });
  const choose = (next: Mode) => {
    setChosenMode(next);
    start.reset();
  };

  if (!session) return null;

  let output: string | null = null;
  let outputError: string | null = null;
  try {
    output = outputOf(shown);
  } catch (error) {
    outputError = getErrorMessage(error);
  }

  const placeholder =
    mode === 'compile'
    ? 'Paste a valid manifest JSON object to compile it with the reasoning compiler.'
      : 'Paste a compiled manifest JSON object to round-trip it back into a natural-language description.';

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Capabilities"
        title="Compiler"
        subtitle="The compiler is the source of reproducible artifacts. Prompts compile into deterministic capability manifests; manifests decompile back into a prompt for review."
        actions={
          <div role="group" aria-label="Compiler mode" className="inline-flex rounded-lg border border-border-subtle bg-surface-1 p-0.5">
            <button
              type="button"
              onClick={() => choose('compile')}
              aria-pressed={mode === 'compile'}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                mode === 'compile' ? 'bg-brand text-brand-foreground' : 'text-text-muted hover:text-text-default'
              }`}
            >
              <Sparkles className="size-3.5" /> Compile
            </button>
            <button
              type="button"
              onClick={() => choose('decompile')}
              aria-pressed={mode === 'decompile'}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                mode === 'decompile' ? 'bg-brand text-brand-foreground' : 'text-text-muted hover:text-text-default'
              }`}
            >
              <RotateCcw className="size-3.5" /> Decompile
            </button>
          </div>
        }
      />

      <div className="grid gap-5 lg:grid-cols-2">
        <Surface>
          <SurfaceHeader
            title={mode === 'compile' ? 'Prompt' : 'Manifest'}
            description={
              mode === 'compile'
                ? 'Natural-language capability description.'
                : 'Compiled capability manifest (YAML or JSON).'
            }
          />
          <Textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={placeholder}
            className="min-h-72 font-mono text-sm"
          />
          <div className="mt-4 flex items-center justify-between">
            <div className="text-xs text-text-subtle">
              {input.length.toLocaleString()} characters
            </div>
            <Button
              onClick={() => { cancel.reset(); start.mutate(); }}
              disabled={!input.trim() || start.isPending || active}
            >
              {start.isPending ? 'Starting…' : active ? 'Running…' : (
                <>
                  {mode === 'compile' ? 'Compile' : 'Decompile'}
                  <ArrowRight className="ml-1.5 size-4" />
                </>
              )}
            </Button>
          </div>
          {start.isError && (
            <div role="alert" className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {getErrorMessage(start.error, 'The compiler request failed. Try again.')}
            </div>
          )}
          {latest.isError ? (
            <p role="alert" className="mt-3 text-sm text-destructive">Unable to read your last {mode}: {getErrorMessage(latest.error)}</p>
          ) : null}
          {task ? (
            <div className="mt-3">
              <BackgroundJobStatus
                job={task}
                noun={task.task}
                activity={activityOf(task)}
                failure={task.failure?.message ?? null}
                cancelling={cancel.isPending}
                cancelError={cancel.isError ? getErrorMessage(cancel.error) : null}
                onCancel={() => cancel.mutate(task.jobId)}
              />
            </div>
          ) : null}
        </Surface>

        <Surface>
          <SurfaceHeader
            title={mode === 'compile' ? 'Manifest' : 'Prompt'}
            description={
              mode === 'compile'
                ? 'The compiled capability manifest.'
                : 'A natural-language reconstruction of the manifest.'
            }
          />
          {outputError ? (
            <p role="alert" className="text-sm text-destructive">{outputError}</p>
          ) : output === null ? (
            <EmptyState
              icon={Compass}
              title="No output yet"
              description={`${mode === 'compile' ? 'Compile' : 'Decompile'} a ${mode === 'compile' ? 'prompt' : 'manifest'} to see the result here.`}
              className="border-0 bg-transparent shadow-none p-12"
            />
          ) : (
            <div className="space-y-3">
              <pre tabIndex={0} className="max-h-96 overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
                {output}
              </pre>
            </div>
          )}
        </Surface>
      </div>

      <Surface>
        <div className="text-xs text-text-subtle">
          The compiler is deterministic: same prompt in, same manifest hash out. Save a manifest from the
          editor to round-trip through the compiler; the CAS stores every artifact by content hash.
        </div>
      </Surface>
    </div>
  );
}
