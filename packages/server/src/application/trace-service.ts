import type { NamedTraceRun, TraceOperationalSummary, TracePromptRisk, TraceRun, TraceRunSort, TraceSpan } from '../repos/trace.js';
import type { TraceScore } from '../repos/trace-score.js';

/**
 * Filters, order and paging for listing traces: environment, status, name substring, actor and a time
 * range.
 */
export interface TraceListOptions {
  page?: number;
  pageSize?: number;
  environment?: string;
  status?: 'running' | 'success' | 'error';
  nameLike?: string;
  actorId?: string;
  fromTime?: string;
  toTime?: string;
  /** Newest first (the default), or most expensive first. */
  sort?: TraceRunSort;
}

/** Look-back window in days and optional environment for trace roll-ups. */
export interface TraceRollupOptions {
  days?: number;
  environment?: string;
}

/** Look-back window in days and optional evaluator for summarising trace scores. */
export interface TraceScoreSummaryOptions {
  days?: number;
  evaluator?: string;
}

/** Caller-supplied options for one automatic evaluation run. */
export interface TraceAutoEvalOptions {
  judgeModel?: string;
  /** Overrides the server's configured provider for the judge. */
  judgeProvider?: string;
  judgePrompt?: string;
}

interface TraceStore {
  findByIdInOrg(id: string, organizationId: string): NamedTraceRun | null;
  findSpansByRun(traceRunId: string): TraceSpan[];
  listByOrg(organizationId: string, options: TraceListOptions): { items: NamedTraceRun[]; total: number };
  rollupByOrg(organizationId: string, options: TraceRollupOptions): Array<{
    day: string;
    tokens: number;
    cost: number;
    runs: number;
  }>;
  operationalSummary(organizationId: string, days?: number): TraceOperationalSummary;
  promptRiskByOrg(organizationId: string, days?: number, limit?: number): TracePromptRisk[];
}

/** Page number (1-based) and page size for listing a run's scores. */
export interface TraceScorePageOptions {
  page: number;
  pageSize: number;
}

interface TraceScoreStore {
  pageByRun(traceRunId: string, options: TraceScorePageOptions): { items: TraceScore[]; total: number };
  summaryByOrg(organizationId: string, options: TraceScoreSummaryOptions): {
    totals: number;
    perEvaluator: Array<{ evaluator: string; count: number }>;
  };
}

interface TraceEvaluator {
  run(traceRunId: string, options: TraceAutoEvalOptions): Promise<number>;
}

/** Repositories and the evaluator a trace service is built from. */
export interface TraceServiceDependencies {
  traces: TraceStore;
  scores: TraceScoreStore;
  evaluator: TraceEvaluator;
}

/** A trace run, with the capability it ran, and its spans. */
export interface TraceDetail {
  run: NamedTraceRun;
  spans: TraceSpan[];
}

/** A trace run with one page of the scores recorded against it and the run's total score count. */
export interface TraceScores {
  run: TraceRun;
  items: TraceScore[];
  total: number;
}

/** Coordinates tenant-scoped trace reads and trace evaluation use cases. */
export class TraceService {
  constructor(private readonly deps: TraceServiceDependencies) {}

  list(organizationId: string, options: TraceListOptions): { items: NamedTraceRun[]; total: number } {
    return this.deps.traces.listByOrg(organizationId, options);
  }

  rollup(organizationId: string, options: TraceRollupOptions) {
    return this.deps.traces.rollupByOrg(organizationId, options);
  }

  operationalSummary(organizationId: string, days = 7) {
    return this.deps.traces.operationalSummary(organizationId, days);
  }

  promptRisk(organizationId: string, days = 30, limit = 25): TracePromptRisk[] {
    return this.deps.traces.promptRiskByOrg(organizationId, days, limit);
  }

  get(organizationId: string, traceRunId: string): TraceDetail | null {
    const run = this.deps.traces.findByIdInOrg(traceRunId, organizationId);
    if (!run) return null;
    return { run, spans: this.deps.traces.findSpansByRun(traceRunId) };
  }

  scores(organizationId: string, traceRunId: string, options: TraceScorePageOptions): TraceScores | null {
    const run = this.deps.traces.findByIdInOrg(traceRunId, organizationId);
    if (!run) return null;
    return { run, ...this.deps.scores.pageByRun(traceRunId, options) };
  }

  async autoEval(
    organizationId: string,
    traceRunId: string,
    options: TraceAutoEvalOptions,
  ): Promise<number | null> {
    if (!this.deps.traces.findByIdInOrg(traceRunId, organizationId)) return null;
    return this.deps.evaluator.run(traceRunId, options);
  }

  summary(organizationId: string, options: TraceScoreSummaryOptions) {
    return this.deps.scores.summaryByOrg(organizationId, options);
  }
}

/** Builds the trace service from its dependencies. */
export function createTraceService(deps: TraceServiceDependencies): TraceService {
  return new TraceService(deps);
}
