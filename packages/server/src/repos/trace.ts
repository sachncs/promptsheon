import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { camelize } from './base.js';
import { redactTelemetry } from '../observability/redaction.js';

/** A trace of one execution: who ran it, when, its status and total tokens and cost. */
export interface TraceRun {
  id: string;
  organizationId: string;
  actorId: string | null;
  executionId: string | null;
  sessionId: string | null;
  environment: string;
  name: string;
  startTime: string;
  endTime: string | null;
  status: 'running' | 'success' | 'error';
  attributes: Record<string, unknown>;
  totalTokens: number;
  totalCostUsd: number;
  model: string | null;
}

/** The capability version a trace run executed, so a run can be named by what it ran. */
export interface TraceRunCapability {
  id: string;
  name: string;
  version: number;
}

/**
 * A trace run with the capability version it executed, or null when the run cannot be tied to
 * one of its organization's capabilities (a draft preview, or a run of another kind).
 */
export interface NamedTraceRun extends TraceRun {
  capability: TraceRunCapability | null;
}

/** How a list of trace runs is ordered: newest first, or most expensive first. */
export type TraceRunSort = 'newest' | 'cost';

/** One step within a trace, with timing, model, token usage, cost and its input and output text. */
export interface TraceSpan {
  id: string;
  traceRunId: string;
  parentSpanId: string | null;
  name: string;
  kind: 'internal' | 'llm' | 'tool' | 'retrieval' | 'agent';
  startTime: string;
  endTime: string | null;
  status: 'ok' | 'error';
  attributes: Record<string, unknown>;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  inputText: string | null;
  outputText: string | null;
}

/** Aggregate runs, errors, latency, tokens, cost and models over a set of traces. */
export interface TraceOperationalSummary {
  runs: number;
  errors: number;
  averageLatencyMs: number;
  tokens: number;
  cost: number;
  models: Array<{ model: string; runs: number; errors: number; tokens: number; cost: number }>;
}

/** Usage and error statistics for one prompt with the risk signals derived from them. */
export interface TracePromptRisk {
  promptKey: string;
  runs: number;
  errors: number;
  errorRate: number;
  tokens: number;
  cost: number;
  actors: number;
  lastSeen: string;
  signals: Array<'error-rate' | 'token-burn' | 'volume'>;
  risk: 'medium' | 'high';
}

interface TraceRunRow {
  id: string;
  organization_id: string;
  actor_id: string | null;
  execution_id: string | null;
  session_id: string | null;
  environment: string;
  name: string;
  start_time: string;
  end_time: string | null;
  status: string;
  attributes: string;
  total_tokens: number;
  total_cost_usd: number;
  model: string | null;
}

interface TraceSpanRow {
  id: string;
  trace_run_id: string;
  parent_span_id: string | null;
  name: string;
  kind: string;
  start_time: string;
  end_time: string | null;
  status: string;
  attributes: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  input_text: string | null;
  output_text: string | null;
}

const TRUNCATE_TEXT_BYTES = 8 * 1024;

function truncate(text: string | null): string | null {
  if (text === null) return null;
  return text.length > TRUNCATE_TEXT_BYTES ? text.slice(0, TRUNCATE_TEXT_BYTES) + '…' : text;
}

function rowToRun(r: TraceRunRow): TraceRun {
  const camel = camelize(r as unknown as Record<string, unknown>);
  return {
    ...(camel as unknown as TraceRun),
    attributes: JSON.parse(r.attributes) as Record<string, unknown>,
    status: r.status as TraceRun['status'],
  };
}

/** The capability columns {@link NAMED_RUN_SELECT} adds to a trace run row. */
interface NamedTraceRunRow extends TraceRunRow {
  run_capability_id: string | null;
  run_capability_name: string | null;
  run_capability_version: number | null;
}

/**
 * Trace runs (`tr`) with the capability version each executed. The run's execution record names
 * the version it was submitted for; a run whose execution is not recorded yet, or that knew no
 * version, falls back to the version whose manifest hash it ran (`attributes.manifestHash`). A
 * capability is used only when it belongs to the run's own organization.
 */
const NAMED_RUN_SELECT = `
  SELECT tr.*,
         COALESCE(ec.id, mc.id) AS run_capability_id,
         COALESCE(ec.name, mc.name) AS run_capability_name,
         CASE WHEN ec.id IS NOT NULL THEN cv.version WHEN mc.id IS NOT NULL THEN md.version END AS run_capability_version
    FROM trace_runs tr
    LEFT JOIN executions e ON e.id = tr.execution_id
    LEFT JOIN capability_versions cv ON cv.id = e.capability_version_id
    LEFT JOIN capabilities ec ON ec.id = cv.capability_id
      AND EXISTS (SELECT 1 FROM projects p JOIN workspaces w ON w.id = p.workspace_id
                   WHERE p.id = ec.project_id AND w.org_id = tr.organization_id)
    LEFT JOIN manifest_dag md ON md.organization_id = tr.organization_id
      AND md.manifest_hash = json_extract(tr.attributes, '$.manifestHash')
    LEFT JOIN capabilities mc ON mc.id = md.capability_id
      AND EXISTS (SELECT 1 FROM projects p JOIN workspaces w ON w.id = p.workspace_id
                   WHERE p.id = mc.project_id AND w.org_id = tr.organization_id)`;

function rowToNamedRun(r: NamedTraceRunRow): NamedTraceRun {
  const { run_capability_id: id, run_capability_name: name, run_capability_version: version, ...run } = r;
  return {
    ...rowToRun(run),
    capability: id !== null && name !== null && version !== null ? { id, name, version } : null,
  };
}

/** ORDER BY clause of each {@link TraceRunSort}; ties fall back to newest first. */
const RUN_ORDER: Readonly<Record<TraceRunSort, string>> = {
  newest: 'tr.start_time DESC, tr.rowid DESC',
  cost: 'tr.total_cost_usd DESC, tr.start_time DESC, tr.rowid DESC',
};

function rowToSpan(s: TraceSpanRow): TraceSpan {
  const base = camelize(s as unknown as Record<string, unknown>);
  return {
    id: base['id'] as string,
    traceRunId: base['traceRunId'] as string,
    parentSpanId: base['parentSpanId'] as string | null,
    name: base['name'] as string,
    kind: base['kind'] as TraceSpan['kind'],
    startTime: base['startTime'] as string,
    endTime: base['endTime'] as string | null,
    status: base['status'] as TraceSpan['status'],
    attributes: JSON.parse(s.attributes) as Record<string, unknown>,
    model: base['model'] as string | null,
    promptTokens: base['promptTokens'] as number | null,
    completionTokens: base['completionTokens'] as number | null,
    totalTokens: base['totalTokens'] as number | null,
    costUsd: base['costUsd'] as number | null,
    inputText: base['inputText'] as string | null,
    outputText: base['outputText'] as string | null,
  };
}

/** Fields needed to open a trace run. */
export interface CreateTraceRunInput {
  organizationId: string;
  actorId?: string | null;
  executionId?: string | null;
  sessionId?: string | null;
  environment?: string;
  name: string;
  attributes?: Record<string, unknown>;
  model?: string | null;
}

/** Fields needed to record a span. */
export interface CreateTraceSpanInput {
  id?: string;
  traceRunId: string;
  parentSpanId?: string | null;
  name: string;
  kind?: TraceSpan['kind'];
  attributes?: Record<string, unknown>;
  model?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  inputText?: string | null;
  outputText?: string | null;
  startTime?: string;
}

/**
 * TraceRepo — persistent storage for distributed traces. The
 * companion tracer in `observability/trace-context.ts` creates a
 * new TraceRun for each execution; child spans are appended via
 * `addSpan`; the run is finalised via `finalize` which aggregates
 * tokens / cost across child spans.
 */
export class TraceRepo {
  constructor(private readonly db: Database.Database) {}

  startRun(input: CreateTraceRunInput): TraceRun {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO trace_runs (id, organization_id, actor_id, execution_id, session_id,
          environment, name, start_time, status, attributes, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      )
      .run(
        id,
        input.organizationId,
        input.actorId ?? null,
        input.executionId ?? null,
        input.sessionId ?? null,
        input.environment ?? 'dev',
        input.name,
        now,
        JSON.stringify(input.attributes ?? {}),
        input.model ?? null,
      );
    return this.findById(id)!;
  }

  /** Attach the execution row after it has been persisted. */
  attachExecution(traceRunId: string, executionId: string): void {
    this.db.prepare('UPDATE trace_runs SET execution_id = ? WHERE id = ?').run(executionId, traceRunId);
  }

  finalize(
    id: string,
    status: 'success' | 'error',
    totals?: { tokens?: number; costUsd?: number },
  ): void {
    const row = this.db
      .prepare(
        'SELECT SUM(COALESCE(total_tokens,0)) AS tokens, SUM(COALESCE(cost_usd,0)) AS cost FROM trace_spans WHERE trace_run_id = ?',
      )
      .get(id) as { tokens: number | null; cost: number | null } | undefined;
    this.db
      .prepare(
        `UPDATE trace_runs
         SET end_time = ?, status = ?, total_tokens = ?, total_cost_usd = ?
         WHERE id = ?`,
      )
      .run(
        new Date().toISOString(),
        status,
        totals?.tokens ?? row?.tokens ?? 0,
        totals?.costUsd ?? row?.cost ?? 0,
        id,
      );
  }

  addSpan(input: CreateTraceSpanInput): TraceSpan {
    const id = input.id ?? randomUUID();
    const attributes = redactTelemetry(input.attributes ?? {});
    const inputText = redactTelemetry(input.inputText ?? null);
    const outputText = redactTelemetry(input.outputText ?? null);
    this.db
      .prepare(
        `INSERT INTO trace_spans (id, trace_run_id, parent_span_id, name, kind, start_time,
          status, attributes, model, prompt_tokens, completion_tokens, total_tokens, cost_usd,
          input_text, output_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.traceRunId,
        input.parentSpanId ?? null,
        input.name,
        input.kind ?? 'internal',
        input.startTime ?? new Date().toISOString(),
        'ok',
        JSON.stringify(attributes),
        input.model ?? null,
        input.promptTokens ?? null,
        input.completionTokens ?? null,
        input.totalTokens ?? null,
        input.costUsd ?? null,
        truncate(typeof inputText === 'string' ? inputText : null),
        truncate(typeof outputText === 'string' ? outputText : null),
      );
    const row = this.db.prepare('SELECT * FROM trace_spans WHERE id = ?').get(id) as TraceSpanRow;
    return rowToSpan(row);
  }

  findSpansByRun(traceRunId: string): TraceSpan[] {
    const rows = this.db
      .prepare('SELECT * FROM trace_spans WHERE trace_run_id = ? ORDER BY start_time ASC')
      .all(traceRunId) as TraceSpanRow[];
    return rows.map(rowToSpan);
  }

  finishSpan(
    id: string,
    patch: {
      status?: 'ok' | 'error';
      endTime?: string;
      model?: string;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      costUsd?: number;
      outputText?: string;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE trace_spans
         SET status = COALESCE(?, status),
             end_time = COALESCE(?, end_time),
             model = COALESCE(?, model),
             prompt_tokens = COALESCE(?, prompt_tokens),
             completion_tokens = COALESCE(?, completion_tokens),
             total_tokens = COALESCE(?, total_tokens),
             cost_usd = COALESCE(?, cost_usd),
             output_text = COALESCE(?, output_text)
         WHERE id = ?`,
      )
      .run(
        patch.status ?? null,
        patch.endTime ?? new Date().toISOString(),
        patch.model ?? null,
        patch.promptTokens ?? null,
        patch.completionTokens ?? null,
        patch.totalTokens ?? null,
        patch.costUsd ?? null,
        patch.outputText ?? null,
        id,
      );
  }

  findById(id: string): TraceRun | null {
    const row = this.db
      .prepare('SELECT * FROM trace_runs WHERE id = ?')
      .get(id) as TraceRunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /** Return a trace run, with the capability it ran, only when it belongs to the requested organization. */
  findByIdInOrg(id: string, organizationId: string): NamedTraceRun | null {
    const row = this.db
      .prepare(`${NAMED_RUN_SELECT} WHERE tr.id = ? AND tr.organization_id = ?`)
      .get(id, organizationId) as NamedTraceRunRow | undefined;
    return row ? rowToNamedRun(row) : null;
  }

  /**
   * The trace run an execution record was attached to, only when it belongs to
   * the requested organization; the newest when several were, with runs started
   * in the same millisecond ordered by insertion (`rowid`), since ids are random.
   */
  findByExecutionInOrg(executionId: string, organizationId: string): TraceRun | null {
    const row = this.db
      .prepare('SELECT * FROM trace_runs WHERE execution_id = ? AND organization_id = ? ORDER BY start_time DESC, rowid DESC LIMIT 1')
      .get(executionId, organizationId) as TraceRunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /**
   * The newest trace run a durable execution job recorded (each attempt
   * starts its own), only when it belongs to the requested organization.
   * `since` is when the job was created: no run of it starts earlier, so only
   * the organization's runs from then on are read.
   */
  findLatestOfJobInOrg(jobId: string, organizationId: string, since: string): TraceRun | null {
    const row = this.db
      .prepare(
        `SELECT * FROM trace_runs
         WHERE organization_id = ? AND start_time >= ? AND json_extract(attributes, '$.executionJobId') = ?
         ORDER BY start_time DESC, rowid DESC LIMIT 1`,
      )
      .get(organizationId, since, jobId) as TraceRunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /**
   * Paginated list of trace runs for an organization, each with the capability it ran; newest
   * first, or most expensive first when `sort` is `cost`. Supports filtering by environment,
   * status, actor, start time and a free-text match against the run name.
   */
  listByOrg(
    organizationId: string,
    opts: {
      page?: number;
      pageSize?: number;
      environment?: string;
      status?: string;
      nameLike?: string;
      actorId?: string;
      fromTime?: string;
      toTime?: string;
      sort?: TraceRunSort;
    } = {},
  ): { items: NamedTraceRun[]; total: number } {
    const page = opts.page ?? 1;
    const pageSize = Math.min(opts.pageSize ?? 25, 200);
    const conds: string[] = ['tr.organization_id = ?'];
    const args: unknown[] = [organizationId];
    if (opts.environment) {
      conds.push('tr.environment = ?');
      args.push(opts.environment);
    }
    if (opts.status) {
      conds.push('tr.status = ?');
      args.push(opts.status);
    }
    if (opts.actorId) {
      conds.push('tr.actor_id = ?');
      args.push(opts.actorId);
    }
    if (opts.nameLike) {
      conds.push('tr.name LIKE ?');
      args.push(`%${opts.nameLike}%`);
    }
    if (opts.fromTime) {
      conds.push('tr.start_time >= ?');
      args.push(opts.fromTime);
    }
    if (opts.toTime) {
      conds.push('tr.start_time <= ?');
      args.push(opts.toTime);
    }
    const where = `WHERE ${conds.join(' AND ')}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM trace_runs tr ${where}`).get(...args) as {
      c: number;
    }).c;
    const rows = this.db
      .prepare(`${NAMED_RUN_SELECT} ${where} ORDER BY ${RUN_ORDER[opts.sort ?? 'newest']} LIMIT ? OFFSET ?`)
      .all(...args, pageSize, (page - 1) * pageSize) as NamedTraceRunRow[];
    return { items: rows.map(rowToNamedRun), total };
  }

  /**
   * Aggregate per-day rollup of token usage + cost for an
   * organization, used by the analytics page.
   */
  rollupByOrg(
    organizationId: string,
    opts: { days?: number; environment?: string } = {},
  ): Array<{ day: string; tokens: number; cost: number; runs: number }> {
    const days = opts.days ?? 30;
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const envClause = opts.environment ? ' AND environment = ?' : '';
    const args: unknown[] = [organizationId, since];
    if (opts.environment) args.push(opts.environment);
    return this.db
      .prepare(
        `SELECT substr(start_time, 1, 10) AS day,
                SUM(total_tokens) AS tokens,
                SUM(total_cost_usd) AS cost,
                COUNT(*) AS runs
         FROM trace_runs
         WHERE organization_id = ? AND start_time >= ?${envClause}
         GROUP BY day
         ORDER BY day DESC`,
      )
      .all(...args) as Array<{ day: string; tokens: number; cost: number; runs: number }>;
  }

  operationalSummary(organizationId: string, days = 7): TraceOperationalSummary {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const totals = this.db.prepare(`
      SELECT COUNT(*) AS runs,
             COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS errors,
             COALESCE(AVG(CASE WHEN end_time IS NOT NULL THEN (julianday(end_time) - julianday(start_time)) * 86400000.0 END), 0) AS average_latency_ms,
             COALESCE(SUM(total_tokens), 0) AS tokens,
             COALESCE(SUM(total_cost_usd), 0) AS cost
      FROM trace_runs
      WHERE organization_id = ? AND start_time >= ?
    `).get(organizationId, since) as { runs: number; errors: number; average_latency_ms: number; tokens: number; cost: number };
    const models = this.db.prepare(`
      SELECT COALESCE(model, 'unknown') AS model,
             COUNT(*) AS runs,
             SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
             COALESCE(SUM(total_tokens), 0) AS tokens,
             COALESCE(SUM(total_cost_usd), 0) AS cost
      FROM trace_runs
      WHERE organization_id = ? AND start_time >= ?
      GROUP BY COALESCE(model, 'unknown')
      ORDER BY runs DESC
      LIMIT 20
    `).all(organizationId, since) as TraceOperationalSummary['models'];
    return {
      runs: totals.runs,
      errors: totals.errors,
      averageLatencyMs: totals.average_latency_ms,
      tokens: totals.tokens,
      cost: totals.cost,
      models,
    };
  }

  /**
   * Find prompt/agent identities with repeat failures or unusual resource
   * consumption. The query only reads redacted trace metadata and keeps the
   * organization boundary in SQL so a dashboard cannot cross tenants.
   */
  promptRiskByOrg(organizationId: string, days = 30, limit = 25): TracePromptRisk[] {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT
           COALESCE(NULLIF(json_extract(attributes, '$.agentHash'), ''), name) AS prompt_key,
           COUNT(*) AS runs,
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
           COALESCE(SUM(total_tokens), 0) AS tokens,
           COALESCE(SUM(total_cost_usd), 0) AS cost,
           COUNT(DISTINCT actor_id) AS actors,
           MAX(start_time) AS last_seen
         FROM trace_runs
         WHERE organization_id = ? AND start_time >= ?
         GROUP BY prompt_key
         HAVING errors >= 2 OR tokens >= 10000 OR runs >= 50
         ORDER BY (errors * 5.0 + tokens / 10000.0 + runs / 50.0) DESC, last_seen DESC
         LIMIT ?`,
      )
      .all(organizationId, since, Math.min(limit, 200)) as Array<{
      prompt_key: string;
      runs: number;
      errors: number;
      tokens: number;
      cost: number;
      actors: number;
      last_seen: string;
    }>;

    return rows.map((row) => {
      const errorRate = row.runs > 0 ? row.errors / row.runs : 0;
      const signals: TracePromptRisk['signals'] = [];
      if (row.errors >= 2 && errorRate >= 0.2) signals.push('error-rate');
      if (row.tokens >= 10_000) signals.push('token-burn');
      if (row.runs >= 50) signals.push('volume');
      const high = row.errors >= 5 || errorRate >= 0.5 || row.tokens >= 100_000;
      return {
        promptKey: row.prompt_key,
        runs: row.runs,
        errors: row.errors,
        errorRate,
        tokens: row.tokens,
        cost: row.cost,
        actors: row.actors,
        lastSeen: row.last_seen,
        signals,
        risk: high ? 'high' : 'medium',
      };
    });
  }
}
