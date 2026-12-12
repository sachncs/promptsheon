'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Beaker, Play, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import type { PlaygroundRun } from '@/lib/api';
import { isJobActive, JOB_POLL_MS, modelTaskApi, playgroundRunOf, playgroundSweepOf, type ModelTask } from '@/lib/background-runs-api';
import { BackgroundJobStatus } from '@/components/brand/background-job';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Button } from '@/components/ui/button';
import { Field, FieldGroup } from '@/components/brand/field';
import { ThemedSelect } from '@/components/brand/themed-select';
import { StatusPill } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { getErrorMessage } from '@/lib/errors';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, isLlmProvider, type LlmProvider } from '@promptsheon/shared/config';
import { formatUsd } from '@/lib/utils';

interface Variant {
  prompt: string;
  temperature: number;
}

const DEFAULT_PROMPT = 'You are a helpful assistant. Summarise the following customer feedback in 1 sentence.';
const DEFAULT_TEMP = 0.7;

type PlaygroundTaskName = 'playground-complete' | 'playground-sweep';

/**
 * The caller's newest playground task of one kind, polled while it goes, with
 * ways to start another and to cancel it. The task runs on the server: it
 * carries on if the page is left, and is found again when the page reloads.
 */
function usePlaygroundTask(name: PlaygroundTaskName, start: () => Promise<ModelTask>) {
  const queryClient = useQueryClient();
  const key = ['model-tasks', name] as const;
  const latest = useQuery({
    queryKey: key,
    queryFn: () => modelTaskApi.latest([name]),
    refetchInterval: (query) => (isJobActive(query.state.data) ? JOB_POLL_MS : false),
  });
  const run = useMutation({
    mutationFn: start,
    onSuccess: (started) => queryClient.setQueryData(key, started),
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => modelTaskApi.cancel(jobId),
    onSuccess: (cancelled) => queryClient.setQueryData(key, cancelled),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const task = latest.data ?? null;
  return { latest, task, active: isJobActive(task), run, cancel };
}

/** What a running playground task is doing: the variants answered so far, or the call it waits on. */
function playgroundActivity(task: ModelTask, sweep: boolean): string {
  const { modelCalls, spentUsd } = task.progress;
  const spent = formatUsd(spentUsd);
  if (!sweep) return modelCalls === 0 ? 'Waiting for the model' : `Answered, ${spent} spent`;
  return `${modelCalls} variant${modelCalls === 1 ? '' : 's'} answered, ${spent} spent`;
}

/** Failure code of a run whose stored endpoint key the server could no longer read. */
const KEY_UNAVAILABLE = 'PLAYGROUND_KEY_UNAVAILABLE';

/**
 * Why a playground task failed, as the page tells it. A run picked up again
 * (after a restart or a reload) whose endpoint key could no longer be read
 * says to enter the key and run again, since running again without it fails
 * the same way.
 */
function playgroundFailure(task: ModelTask): string | null {
  if (task.failure?.code === KEY_UNAVAILABLE) {
    return 'its endpoint API key could no longer be read (the vault key that sealed it was retired or is unavailable). Enter the API key and run again.';
  }
  return task.failure?.message ?? null;
}

/** A completed task's result, or why it cannot be read; both null while it goes or when it ended without one. */
function resultOf<T>(task: ModelTask | null, read: (task: ModelTask) => T): { value: T | null; error: string | null } {
  if (task?.state !== 'completed') return { value: null, error: null };
  try {
    return { value: read(task), error: null };
  } catch (error) {
    return { value: null, error: getErrorMessage(error) };
  }
}

export default function PlaygroundPage() {
  const session = useRequireSession();
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [model, setModel] = useState<string>(DEFAULT_LLM_MODEL);
  const [provider, setProvider] = useState<LlmProvider>(DEFAULT_LLM_PROVIDER);
  const [baseUrl, setBaseUrl] = useState('https://api.minimax.io/anthropic');
  const [apiKey, setApiKey] = useState('');
  const [temperature, setTemperature] = useState(DEFAULT_TEMP);
  const [variants, setVariants] = useState<Variant[]>([]);

  const target = { model, provider, ...(provider === 'custom' ? { baseUrl, apiKey } : {}) };
  const single = usePlaygroundTask('playground-complete', () => modelTaskApi.playgroundComplete({ ...target, prompt, temperature }));
  const sweep = usePlaygroundTask('playground-sweep', () => modelTaskApi.playgroundSweep({ base: { ...target, prompt }, variants }));
  const singleResult = resultOf(single.task, playgroundRunOf);
  const sweepResult = resultOf(sweep.task, playgroundSweepOf);
  const sweepResults = sweepResult.value?.variants ?? [];

  const showSweep = useMemo(() => variants.length >= 1, [variants.length]);

  if (!session) return null;

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/app"
          className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default"
        >
          <ArrowLeft className="h-3 w-3" /> Control plane
        </Link>
      </div>

      <PageHeader
        eyebrow="Iteration"
        title="Playground"
        subtitle="Iterate a single prompt against the gateway with cache + fallback enabled, then run a parameter sweep to compare."
      />

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Prompt"
          description="The prompt sent to the model. Cache keys include tenant/actor scope, provider, model, temperature, and endpoint identity."
        />
        <div className="px-5 pb-5">
          <textarea
            rows={5}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            className="w-full rounded-md border border-border-subtle bg-surface-1 p-3 font-mono text-xs leading-relaxed"
          />
        </div>
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Target" />
        <FieldGroup>
          <div className="grid grid-cols-1 gap-4 px-5 pb-5 md:grid-cols-4">
            <Field label="Provider" htmlFor="play-provider">
              <ThemedSelect id="play-provider"
                value={provider}
                onValueChange={(v) => {
                  if (isLlmProvider(v)) setProvider(v);
                }}
                options={[
                  { value: 'openai', label: 'OpenAI' },
                  { value: 'anthropic', label: 'Anthropic' },
                  { value: 'bedrock', label: 'Bedrock' },
                  { value: 'custom', label: 'Custom endpoint' },
                ]}
              />
            </Field>
            <Field label="Model" htmlFor="play-model">
              <input
                id="play-model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-1.5 text-sm"
              />
            </Field>
            <Field
              label="Temperature"
              htmlFor="play-temp"
              hint="0 = deterministic, 2 = chaotic"
            >
              <input
                id="play-temp"
                type="number"
                step={0.1}
                min={0}
                max={2}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
                className="w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-1.5 text-sm font-mono"
              />
            </Field>
            <Field label="" htmlFor="play-run">
              <Button
                id="play-run"
                onClick={() => { single.cancel.reset(); single.run.mutate(); }}
                disabled={single.run.isPending || single.active || !prompt}
              >
                <Play className="mr-1.5 h-3.5 w-3.5" />
                {single.run.isPending || single.active ? 'Running…' : 'Run'}
              </Button>
            </Field>
            {provider === 'custom' && (
              <>
                <Field label="Base URL" htmlFor="play-baseurl">
                  <input
                    id="play-baseurl"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    className="w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-1.5 text-sm font-mono"
                  />
                </Field>
                <Field label="API key" htmlFor="play-apikey" hint="kept encrypted with the run">
                  <input
                    id="play-apikey"
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    className="w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-1.5 text-sm font-mono"
                    autoComplete="off"
                  />
                </Field>
              </>
            )}
          </div>
        </FieldGroup>
      </Surface>

      {single.task && (
        <Surface>
          <BackgroundJobStatus
            job={single.task}
            noun="run"
            activity={playgroundActivity(single.task, false)}
            failure={playgroundFailure(single.task)}
            cancelling={single.cancel.isPending}
            cancelError={single.cancel.isError ? getErrorMessage(single.cancel.error) : null}
            onCancel={() => { if (single.task) single.cancel.mutate(single.task.jobId); }}
          />
        </Surface>
      )}
      {singleResult.value && <RunCard run={singleResult.value} />}
      {(single.run.error || single.latest.error || singleResult.error) && (
        <Surface>
          <div role="alert" className="px-5 py-4 text-sm text-destructive">
            {singleResult.error ?? getErrorMessage(single.run.error ?? single.latest.error, 'The provider request failed.')}
          </div>
        </Surface>
      )}

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Parameter sweep"
          description="Run the prompt across N variants in parallel — different temperatures, or different prompts — and compare latency, tokens, cost, and output side-by-side."
          actions={
            <Button size="sm" variant="ghost" onClick={() => setVariants((v) => [...v, { prompt, temperature }])}>
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              Capture current as variant
            </Button>
          }
        />
        <ul className="divide-y divide-border-subtle">
          {variants.length === 0 && (
            <li className="px-5 py-6">
              <EmptyState
                className="border-0 bg-transparent shadow-none p-0"
                icon={Beaker}
                title="No variants yet"
                description="Click 'Capture current as variant' to add the current prompt + temperature to the sweep, then run."
              />
            </li>
          )}
          {variants.map((v, idx) => (
            <li key={idx} className="flex items-start gap-3 px-5 py-3 text-sm">
              <span className="mt-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-surface-2 font-mono text-[10px] text-text-muted">
                {idx + 1}
              </span>
              <div className="flex-1 min-w-0">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-xs text-text-muted">temp={v.temperature}</span>
                  <span className="text-text-muted">·</span>
                  <span className="truncate text-text-default">{v.prompt.slice(0, 80)}{v.prompt.length > 80 ? '…' : ''}</span>
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setVariants((vs) => vs.filter((_, i) => i !== idx))}
                aria-label={`Remove variant ${idx + 1}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ul>
        {showSweep && (
          <div className="border-t border-border-subtle px-5 py-3">
            <Button
              onClick={() => { sweep.cancel.reset(); sweep.run.mutate(); }}
              disabled={sweep.run.isPending || sweep.active}
            >
              <Sparkles className="mr-1.5 h-3.5 w-3.5" />
              {sweep.run.isPending || sweep.active ? 'Running sweep…' : `Run ${variants.length} variant${variants.length === 1 ? '' : 's'}`}
            </Button>
          </div>
        )}
        {sweep.task && (
          <div className="border-t border-border-subtle px-5 py-3">
            <BackgroundJobStatus
              job={sweep.task}
              noun="sweep"
              activity={playgroundActivity(sweep.task, true)}
              failure={playgroundFailure(sweep.task)}
              cancelling={sweep.cancel.isPending}
              cancelError={sweep.cancel.isError ? getErrorMessage(sweep.cancel.error) : null}
              onCancel={() => { if (sweep.task) sweep.cancel.mutate(sweep.task.jobId); }}
            />
          </div>
        )}
        {(sweep.run.error || sweep.latest.error || sweepResult.error) && (
          <div role="alert" className="border-t border-border-subtle px-5 py-3 text-sm text-destructive">
            {sweepResult.error ?? getErrorMessage(sweep.run.error ?? sweep.latest.error, 'The parameter sweep failed.')}
          </div>
        )}
      </Surface>

      {sweepResults.length > 0 && (
        <Surface padded={false}>
          <SurfaceHeader
            className="px-5 pt-5"
            title="Sweep results"
            description="Top-to-bottom matches variant order. Hit the cache on subsequent identical runs."
          />
          <ul className="divide-y divide-border-subtle">
            {sweepResults.map((r, idx) => (
              <li key={idx} className="px-5 py-4">
                <div className="mb-2 flex flex-wrap items-baseline gap-2 text-xs text-text-muted">
                  <span className="font-mono text-text-subtle">#{idx + 1}</span>
                  <span>temp={r.variant.temperature}</span>
                  <span>·</span>
                  <span>{r.variant.prompt.slice(0, 64)}{r.variant.prompt.length > 64 ? '…' : ''}</span>
                <StatusPill
                  kind={r.status === 'fulfilled' ? 'active' : 'error'}
                  label={r.status === 'fulfilled' ? 'ok' : 'error'}
                />
                </div>
                {r.value ? (
                  <ResultBlock run={r.value} />
                ) : (
                  <div className="rounded-md bg-surface-0 p-3 text-xs text-destructive">
                    {r.error}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Surface>
      )}
    </div>
  );
}

function RunCard({ run }: { run: PlaygroundRun }) {
  return (
    <Surface padded={false}>
      <SurfaceHeader
        className="px-5 pt-5"
        title="Single run"
        description={`${run.provider}/${run.model}`}
      />
      <ResultBlock run={run} />
    </Surface>
  );
}

function ResultBlock({ run }: { run: PlaygroundRun }) {
  return (
    <div className="px-5 pb-5">
      <pre tabIndex={0} className="max-h-80 overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
        {run.content}
      </pre>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-text-muted">
        <span>{run.promptTokens.toLocaleString()} prompt tokens</span>
        <span>·</span>
        <span>{run.completionTokens.toLocaleString()} completion tokens</span>
        <span>·</span>
        <span>{formatUsd(run.costUsd)}</span>
        <span>·</span>
        <span>{run.latencyMs} ms</span>
        {run.cacheHit && (
          <span className="rounded-full bg-brand/10 px-2 py-0.5 text-[10px] uppercase tracking-wider text-brand-highlight">
            cache hit
          </span>
        )}
      </div>
    </div>
  );
}
