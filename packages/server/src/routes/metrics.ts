import type { FastifyInstance } from 'fastify';
import { constantTimeEqual } from '../identity/apikey.js';
import type { EvidenceSinkMetrics } from '../observability/evidence-sink.js';
import type { InstallMetricsRepo } from '../repos/install-metrics.js';

/** Path a Prometheus scraper reads. */
export const METRICS_PATH = '/metrics';

/** Prometheus text exposition format, version 0.0.4. */
const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** What the metrics endpoint reads; every figure is install-wide. */
export interface MetricsSources {
  installMetrics: Pick<InstallMetricsRepo, 'jobsByState' | 'oldestDueQueuedJob' | 'activeAlertsBySeverity'>;
  evidence: () => EvidenceSinkMetrics;
  alertEvaluationFailures: () => number;
  now?: () => number;
}

interface Sample {
  labels?: Record<string, string>;
  value: number;
}

interface Family {
  name: string;
  help: string;
  type: 'counter' | 'gauge';
  samples: Sample[];
}

/** Escapes a label value as the exposition format requires. */
function labelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function render(families: readonly Family[]): string {
  const lines: string[] = [];
  for (const family of families) {
    lines.push(`# HELP ${family.name} ${family.help}`, `# TYPE ${family.name} ${family.type}`);
    for (const sample of family.samples) {
      const labels = Object.entries(sample.labels ?? {}).map(([key, value]) => `${key}="${labelValue(value)}"`).join(',');
      lines.push(`${family.name}${labels ? `{${labels}}` : ''} ${Number.isFinite(sample.value) ? sample.value : 0}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Collects every metric family from `sources` as of now. */
export function collectMetrics(sources: MetricsSources): string {
  const nowMs = sources.now?.() ?? Date.now();
  const evidence = sources.evidence();
  const oldest = sources.installMetrics.oldestDueQueuedJob(new Date(nowMs).toISOString());
  const memory = process.memoryUsage();
  return render([
    {
      name: 'promptsheon_evidence_events_total',
      help: 'Evidence events by what became of them; dropped or write_failed means evidence was lost.',
      type: 'counter',
      samples: [
        { labels: { outcome: 'accepted' }, value: evidence.accepted },
        { labels: { outcome: 'dropped' }, value: evidence.dropped },
        { labels: { outcome: 'write_failed' }, value: evidence.writeFailures },
      ],
    },
    { name: 'promptsheon_evidence_queue_depth', help: 'Evidence events waiting to be written.', type: 'gauge', samples: [{ value: evidence.queued }] },
    {
      name: 'promptsheon_evidence_busy_retries_total',
      help: 'Evidence writes retried because another connection held the database lock; nothing is lost by a retry.',
      type: 'counter',
      samples: [{ value: evidence.busyRetries }],
    },
    {
      name: 'promptsheon_execution_jobs',
      help: 'Execution jobs in each state, across all organizations.',
      type: 'gauge',
      samples: sources.installMetrics.jobsByState().map(({ state, count }) => ({ labels: { state }, value: count })),
    },
    {
      name: 'promptsheon_execution_oldest_due_job_age_seconds',
      help: 'How long the oldest job due to start has waited; 0 when none is waiting.',
      type: 'gauge',
      samples: [{ value: oldest === null ? 0 : Math.max(0, (nowMs - Date.parse(oldest)) / 1000) }],
    },
    {
      name: 'promptsheon_alerts_active',
      help: 'Active alerts of each severity, across all organizations.',
      type: 'gauge',
      samples: sources.installMetrics.activeAlertsBySeverity().map(({ severity, count }) => ({ labels: { severity }, value: count })),
    },
    {
      name: 'promptsheon_alert_rule_evaluation_failures_total',
      help: 'Alert rule evaluations that failed since the server started.',
      type: 'counter',
      samples: [{ value: sources.alertEvaluationFailures() }],
    },
    { name: 'process_resident_memory_bytes', help: 'Resident memory of the server process.', type: 'gauge', samples: [{ value: memory.rss }] },
    { name: 'process_uptime_seconds', help: 'Seconds since the server process started.', type: 'gauge', samples: [{ value: process.uptime() }] },
  ]);
}

/**
 * Registers `GET /metrics` when `token` is set; without it the route does not
 * exist. A scraper must present `Authorization: Bearer <token>`; organization
 * API keys are never accepted, and the body carries no tenant identifiers.
 */
export function registerMetricsRoutes(app: FastifyInstance, token: string | undefined, sources: MetricsSources): void {
  if (token === undefined) return;
  const expected = `Bearer ${token}`;
  app.get(METRICS_PATH, async (request, reply) => {
    const presented = request.headers.authorization;
    if (typeof presented !== 'string' || !constantTimeEqual(presented, expected)) {
      return reply.code(401).header('www-authenticate', 'Bearer').send({ error: { code: 'UNAUTHORIZED', message: 'a valid metrics token is required' } });
    }
    return reply.header('content-type', CONTENT_TYPE).header('cache-control', 'no-store').send(collectMetrics(sources));
  });
}
