import { z } from 'zod';
import { ManifestSchema } from '@promptsheon/shared/validation';
import type { LlmProvider } from '@promptsheon/shared/config';
import { ApiError, client, ExecutionReplayResponseSchema, ExecutionRunResponseSchema, PlaygroundRunSchema, PlaygroundSweepSchema, SavedConceptSchema } from './api';

/**
 * Clients for work the server runs as durable jobs on a page's behalf: manifest
 * runs from the editor, replays, compiles, knowledge curations and playground
 * runs. Each is
 * started with `Prefer: respond-async`, so the request answers at once with the
 * job; the page then polls it until it ends, can cancel it, and finds it again
 * after a reload. The job carries on on the server when the page is closed.
 */

const JobStateSchema = z.enum(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed']);

/** Where a durable job stands. */
export type JobState = z.infer<typeof JobStateSchema>;

/** Whether a job may still change: it is queued, running, or paused for a person. */
export function isJobActive(job: { state: JobState } | null | undefined): boolean {
  return job?.state === 'queued' || job?.state === 'running' || job?.state === 'paused';
}

/** How often a job that has not ended is read again: often enough to feel live, rare enough to cost nothing. */
export const JOB_POLL_MS = 1_500;

const ManifestRunSchema = z.object({
  executionId: z.string(),
  manifestHash: z.string(),
  environment: z.string(),
  preview: z.boolean(),
  replayOf: z.string().nullable(),
  state: JobStateSchema,
  startedBy: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  progress: z.object({
    nodes: z.array(z.object({ nodeId: z.string(), status: z.enum(['running', 'completed', 'failed', 'skipped', 'cancelled']) })),
  }),
  result: ExecutionRunResponseSchema.nullable(),
  error: z.string().nullable(),
  /** The trace the run recorded, once it ended; a server from before it was reported leaves it out. */
  traceRunId: z.string().nullable().default(null),
});

/** A manifest run as its durable job stands: the nodes it reached, and once it ended its trace or why it has none. */
export type ManifestRun = z.infer<typeof ManifestRunSchema>;

const ReplayRunSchema = z.object({
  originalExecutionId: z.string(),
  run: ManifestRunSchema,
  result: ExecutionReplayResponseSchema.omit({ replayOf: true }).nullable(),
});

/** A replay of an execution: its run, and once it ended with a new execution, the diff against the original. */
export type ReplayRun = z.infer<typeof ReplayRunSchema>;

const ModelTaskFailureSchema = z.object({ status: z.number().int(), code: z.string(), message: z.string() });

const ModelTaskSchema = z.object({
  jobId: z.string(),
  task: z.enum(['knowledge-curation', 'compile', 'decompile', 'playground-complete', 'playground-sweep']),
  state: JobStateSchema,
  startedBy: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  progress: z.object({ modelCalls: z.number().int().nonnegative(), spentUsd: z.number().nonnegative() }),
  result: z.unknown(),
  failure: ModelTaskFailureSchema.nullable(),
  error: z.string().nullable(),
});

/** A model task (a compile, a curation) as its durable job stands: its model calls and spend so far, and its result once it ended. */
export type ModelTask = z.infer<typeof ModelTaskSchema>;

/** Model tasks the compiler page runs. */
export type CompilerTaskName = 'compile' | 'decompile';

function parse<S extends z.ZodTypeAny>(schema: S, raw: unknown, what: string): z.infer<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError(`The server returned invalid ${what} data.`, { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

const respondAsync = { headers: { Prefer: 'respond-async' } } as const;

/** Manifest runs from the editor: start one, follow it, find the newest again, and cancel it. */
export const manifestRunApi = {
  /** Queue a run of a saved manifest; answers once it is queued. */
  start: async (data: { manifestHash: string; inputs: Record<string, unknown>; preview?: boolean }): Promise<ManifestRun> =>
    parse(ManifestRunSchema, (await client.post<unknown>('/executions', data, respondAsync)).data, 'run'),
  get: async (executionId: string): Promise<ManifestRun> =>
    parse(ManifestRunSchema, (await client.get<unknown>(`/executions/${encodeURIComponent(executionId)}/run`)).data, 'run'),
  /** The newest run of the manifest that the caller started, replays aside, or null. */
  latest: async (manifestHash: string): Promise<ManifestRun | null> =>
    parse(z.object({ run: ManifestRunSchema.nullable() }), (await client.get<unknown>('/executions/latest-run', { params: { manifestHash } })).data, 'run').run,
  /** Cancel a run or replay that has not ended; for the person who started it or an admin. */
  cancel: async (executionId: string): Promise<ManifestRun> =>
    parse(ManifestRunSchema, (await client.post<unknown>(`/executions/${encodeURIComponent(executionId)}/cancel`)).data, 'run'),
};

/** Replays of an execution: start one and follow the newest. A replay is cancelled through {@link manifestRunApi.cancel}. */
export const replayRunApi = {
  start: async (executionId: string): Promise<ReplayRun> =>
    parse(ReplayRunSchema, (await client.post<unknown>(`/executions/${encodeURIComponent(executionId)}/replay`, undefined, respondAsync)).data, 'replay'),
  /** The execution's newest replay, running or ended, or null. */
  latest: async (executionId: string): Promise<ReplayRun | null> =>
    parse(z.object({ replay: ReplayRunSchema.nullable() }), (await client.get<unknown>(`/executions/${encodeURIComponent(executionId)}/replays/latest`)).data, 'replay').replay,
};

/** What a playground run is sent to: a provider and model, or a custom endpoint with its own key. */
export interface PlaygroundTarget {
  model: string;
  provider: LlmProvider;
  baseUrl?: string;
  apiKey?: string;
}

/** Model tasks: start a compile, decompile, curation or playground run, follow it, find the caller's newest again, and cancel it. */
export const modelTaskApi = {
  compile: async (manifest: unknown): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.post<unknown>('/compiler/compile', { manifest }, respondAsync)).data, 'compile'),
  decompile: async (manifest: unknown): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.post<unknown>('/compiler/decompile', { manifest }, respondAsync)).data, 'compile'),
  curate: async (document: { title: string; text: string; resource?: string }): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.post<unknown>('/knowledge/curate', document, respondAsync)).data, 'curation'),
  /** Start one playground completion of `prompt` at `temperature`. */
  playgroundComplete: async (request: PlaygroundTarget & { prompt: string; temperature: number }): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.post<unknown>('/playground/complete', request, respondAsync)).data, 'playground'),
  /** Start a playground sweep of `variants` of the base prompt. */
  playgroundSweep: async (request: { base: PlaygroundTarget & { prompt: string }; variants: Array<{ prompt: string; temperature: number }> }): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.post<unknown>('/playground/sweep', request, respondAsync)).data, 'playground'),
  get: async (jobId: string): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.get<unknown>(`/model-tasks/${encodeURIComponent(jobId)}`)).data, 'task'),
  /** The newest of the named tasks the caller asked for, or null. */
  latest: async (tasks: ReadonlyArray<ModelTask['task']>): Promise<ModelTask | null> =>
    parse(z.object({ task: ModelTaskSchema.nullable() }), (await client.get<unknown>('/model-tasks/latest', { params: { tasks: tasks.join(',') } })).data, 'task').task,
  /** Cancel a task that has not ended, and its model call in flight; for the person who asked for it or an admin. */
  cancel: async (jobId: string): Promise<ModelTask> =>
    parse(ModelTaskSchema, (await client.post<unknown>(`/model-tasks/${encodeURIComponent(jobId)}/cancel`)).data, 'task'),
};

/** What a completed compile task produced: the compiled manifest. */
export const compiledManifestOf = (task: ModelTask) => parse(ManifestSchema, task.result, 'compiled manifest');

/** What a completed decompile task produced: the prompt recovered from the compiled manifest. */
export const decompiledPromptOf = (task: ModelTask): string => parse(z.object({ original: z.string() }), task.result, 'decompiled prompt').original;

/** What a completed curation produced: the draft concepts it proposed. */
export const curatedDraftsOf = (task: ModelTask) =>
  parse(z.object({ drafts: z.array(SavedConceptSchema), producer: z.string() }), task.result, 'knowledge').drafts;

/** What a completed playground completion produced: the model's answer with its tokens, cost and latency. */
export const playgroundRunOf = (task: ModelTask) => parse(PlaygroundRunSchema, task.result, 'playground');

/** What a completed playground sweep produced: every variant, with its answer or why it has none. */
export const playgroundSweepOf = (task: ModelTask) => parse(PlaygroundSweepSchema, task.result, 'playground sweep');
