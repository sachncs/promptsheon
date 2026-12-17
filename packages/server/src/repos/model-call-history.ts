import type Database from 'better-sqlite3';

/**
 * The `kind` of the `error.observed` evidence event a failed provider
 * connection test writes, so the provider's status can show the failure: the
 * spend gate's own `model.called` entry for a failed call cannot tell it from
 * a success that reported no usage.
 */
export const CONNECTION_TEST_FAILED_KIND = 'provider.connection-test-failed';

/** Ledger capability a provider connection test's spend is booked under. */
export const CONNECTION_TEST_CAPABILITY = 'provider-connection-test';

/** Where the newest model call of an organization was seen. */
export type ModelCallSource = 'run' | 'model-call' | 'connection-test';

/** The newest model call of an organization that says whether the provider answered. */
export interface LastModelCall {
  outcome: 'succeeded' | 'failed';
  /** When the call ended, ISO 8601. */
  at: string;
  /** The model called, when it was recorded. */
  model: string | null;
  source: ModelCallSource;
  /** Why the call failed, when that was recorded; null for a success. */
  detail: string | null;
}

interface SucceededRow {
  at: string;
  model: string | null;
  execution_id: string | null;
  capability_id: string | null;
}

interface FailedTestRow {
  at: string;
  model: string | null;
  message: string | null;
}

interface SpanRow {
  at: string;
  status: 'ok' | 'error';
  model: string | null;
}

/**
 * Reads, from what model calls already leave behind, an organization's newest
 * model call: `model.called` evidence for calls the provider answered with
 * usage, `llm` trace spans of runs (which end `ok` or `error`), and the
 * `error.observed` entry of a failed connection test. Nothing is polled and
 * nothing is written here; no prompt or output text is read.
 */
export class ModelCallHistoryRepo {
  private readonly lastSucceeded: Database.Statement<[string], SucceededRow>;
  private readonly lastFailedTest: Database.Statement<[string, string], FailedTestRow>;
  private readonly lastRunSpan: Database.Statement<[string], SpanRow>;

  constructor(db: Database.Database) {
    // A refused call, and a failed call the spend gate settled, record `usageReported: false`;
    // the executor's entries carry no such field and are written only for answered calls.
    this.lastSucceeded = db.prepare(`SELECT occurred_at AS at, json_extract(payload_json, '$.model') AS model, execution_id,
        json_extract(payload_json, '$.capabilityId') AS capability_id
      FROM evidence_records
      WHERE organization_id = ? AND event_type = 'model.called' AND COALESCE(json_extract(payload_json, '$.usageReported'), 1) = 1
      ORDER BY occurred_at DESC LIMIT 1`);
    this.lastFailedTest = db.prepare(`SELECT occurred_at AS at, json_extract(payload_json, '$.model') AS model, json_extract(payload_json, '$.message') AS message
      FROM evidence_records
      WHERE organization_id = ? AND event_type = 'error.observed' AND json_extract(payload_json, '$.kind') = ?
      ORDER BY occurred_at DESC LIMIT 1`);
    this.lastRunSpan = db.prepare(`SELECT s.end_time AS at, s.status, COALESCE(s.model, json_extract(s.attributes, '$.model')) AS model
      FROM trace_spans s JOIN trace_runs r ON r.id = s.trace_run_id
      WHERE r.organization_id = ? AND s.kind = 'llm' AND s.end_time IS NOT NULL
      ORDER BY s.end_time DESC LIMIT 1`);
  }

  /** The organization's newest model call, or null when it has made none that was recorded. */
  lastCallInOrg(organizationId: string): LastModelCall | null {
    const candidates: LastModelCall[] = [];
    const succeeded = this.lastSucceeded.get(organizationId);
    if (succeeded) {
      candidates.push({
        outcome: 'succeeded',
        at: succeeded.at,
        model: succeeded.model,
        source: succeeded.capability_id === CONNECTION_TEST_CAPABILITY ? 'connection-test' : succeeded.execution_id === null ? 'model-call' : 'run',
        detail: null,
      });
    }
    const failedTest = this.lastFailedTest.get(organizationId, CONNECTION_TEST_FAILED_KIND);
    if (failedTest) {
      candidates.push({ outcome: 'failed', at: failedTest.at, model: failedTest.model, source: 'connection-test', detail: failedTest.message });
    }
    const span = this.lastRunSpan.get(organizationId);
    if (span) {
      candidates.push({
        outcome: span.status === 'ok' ? 'succeeded' : 'failed',
        at: span.at,
        model: span.model,
        source: 'run',
        detail: span.status === 'ok' ? null : 'a model step of a run failed; its trace has the details',
      });
    }
    // ISO 8601 timestamps in UTC sort as text. On a tie a failure wins: it is the news.
    return candidates.reduce<LastModelCall | null>((newest, call) => {
      if (newest === null || call.at > newest.at) return call;
      if (call.at === newest.at && call.outcome === 'failed') return call;
      return newest;
    }, null);
  }
}
