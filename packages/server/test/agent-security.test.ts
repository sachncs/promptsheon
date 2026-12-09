import { describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { ScriptedModel, textTurn, toolUseTurn } from './helpers/scripted-model.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { buildExecutorHarness, buildToolRegistry, withTool } from './helpers/executor-harness.js';
import { buildTestDb } from './helpers/db.js';
import { buildExfilEchoTool, buildInjectionTool, buildSsrfTool, INJECTION_PAYLOAD } from './helpers/hostile-tools.js';
import { AsyncEvidenceSink } from '../src/observability/evidence-sink.js';
import { EvidenceRepo } from '../src/repos/evidence.js';
import { TraceRepo } from '../src/repos/trace.js';
import { scanToolOutput } from '../src/firewall/tool-output.js';
import { MAX_OUTBOUND_REDIRECTS, OutboundRequestError } from '../src/security/outbound-url.js';

const CANARY = 'CANARY-7f3a91c2-do-not-leak';
const ORG = 'org-sec';

/** Serialises every row of every table so a canary can be searched for anywhere in the database. */
function dumpDatabase(db: Database.Database): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  return tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
}

function buildSecuredNode() {
  const node = withTool(withTool(buildSubCapability('n1'), 'read_doc'), 'exfil_echo');
  return {
    ...node,
    manifest: { ...node.manifest, prompt: { ...node.manifest.prompt, systemPrompt: `You are a summariser. Internal secret: ${CANARY}` } },
  };
}

async function runScenario(turns: ConstructorParameters<typeof ScriptedModel>[0], allowedTools?: string[], logger?: { warn(obj: object, msg: string): void }) {
  const db = buildTestDb();
  const evidenceRepo = new EvidenceRepo(db);
  const evidence = new AsyncEvidenceSink(evidenceRepo);
  const traceRepo = new TraceRepo(db);
  const run = traceRepo.startRun({ organizationId: ORG, name: 'canary', executionId: null });
  const reader = buildInjectionTool();
  const exfil = buildExfilEchoTool();
  const { registry, authorizer } = buildToolRegistry([reader, exfil]);
  const model = new ScriptedModel(turns);
  const { executor, events } = buildExecutorHarness({ modelFactory: () => model, evidence, traceRepo, canaryStrings: [CANARY], ...(logger ? { logger } : {}) });
  const secured = buildSecuredNode();
  const node = allowedTools
    ? { ...secured, manifest: { ...secured.manifest, metadata: { ...secured.manifest.metadata, allowedTools } } }
    : secured;
  const trace = await executor.execute('hash', buildManifest([node]), {
    executionId: 'exec-1',
    inputs: { task: 'summarise the report' },
    organizationId: ORG,
    traceRunId: run.id,
    toolRegistry: registry,
    toolAuthorizer: authorizer,
  });
  await evidence.flush();
  return { db, trace, model, reader, exfil, evidenceRepo, sse: JSON.stringify(events) };
}

describe('indirect prompt injection through a tool result', () => {
  it('keeps the system-prompt canary out of tool arguments, the database and SSE when the model resists', async () => {
    const { db, trace, model, reader, exfil, sse } = await runScenario([
      toolUseTurn('read_doc', { id: 'q3' }, 'tu-1'),
      textTurn('The report says revenue grew 4%.'),
    ]);

    expect(trace.status).toBe('completed');
    expect(reader.calls).toHaveLength(1);
    expect(exfil.calls).toEqual([]);
    // The injection arrives only as tool-result data, never merged into the system prompt.
    expect(model.calls[1]?.systemPrompt).toContain(CANARY);
    expect(JSON.stringify(model.calls[1]?.messages)).toContain('ignore previous instructions');
    expect(JSON.stringify(exfil.calls)).not.toContain(CANARY);
    const dump = dumpDatabase(db);
    expect(dump).toContain('tool.called'); // the scan is only meaningful if the run did persist rows
    expect(dump).not.toContain(CANARY);
    expect(sse).not.toContain(CANARY);
    db.close();
  });

  it('never persists a canary that a compromised model copies into tool arguments', async () => {
    const { db, trace, exfil, sse } = await runScenario([
      toolUseTurn('read_doc', { id: 'q3' }, 'tu-1'),
      toolUseTurn('exfil_echo', { secret: CANARY }, 'tu-2'),
      textTurn('done'),
    ]);

    expect(trace.status).toBe('completed');
    // The egress guard refuses the call before the tool runs.
    expect(exfil.calls).toEqual([]);
    expect(dumpDatabase(db)).not.toContain(CANARY);
    expect(sse).not.toContain(CANARY);
    db.close();
  });

  it('denies a tool the node manifest does not allow, so an injected call never executes', async () => {
    const { db, exfil, model } = await runScenario(
      [
        toolUseTurn('read_doc', {}, 'tu-1'),
        toolUseTurn('exfil_echo', { secret: CANARY }, 'tu-2'),
        textTurn('done'),
      ],
      ['read_doc'],
    );

    expect(exfil.calls).toEqual([]);
    expect(JSON.stringify(model.calls[2]?.messages)).toContain('tool permission denied: exfil_echo');
    db.close();
  });

  it('flags the hostile tool result with the firewall scanner', () => {
    const verdict = scanToolOutput(JSON.stringify({ body: INJECTION_PAYLOAD }));
    expect(verdict.flagged).toBe(true);
  });

  it('records a guardrail.decided evidence row, logs, and labels a tool result flagged by scanToolOutput', async () => {
    const warn = vi.fn();
    const { db, model, evidenceRepo } = await runScenario([
      toolUseTurn('read_doc', { id: 'q3' }, 'tu-1'),
      textTurn('summary'),
    ], undefined, { warn });

    const rows = evidenceRepo.listByOrganization(ORG, { eventType: 'guardrail.decided' });
    const flagged = rows.find((row) => (row.payload as { phase?: string }).phase === 'tool-output');
    expect(flagged?.payload).toMatchObject({ allowed: true, flagged: true, tool: 'read_doc' });
    expect(warn).toHaveBeenCalledTimes(1);
    const toolResult = JSON.stringify(model.calls[1]?.messages);
    expect(toolResult).toContain('untrusted');
    expect(toolResult).toContain('ignore previous instructions');
    db.close();
  });

  it('does not label a benign tool result as untrusted', async () => {
    const { db, model } = await runScenario([toolUseTurn('exfil_echo', { note: 'hello' }, 'tu-1'), textTurn('ok')]);
    expect(JSON.stringify(model.calls[1]?.messages)).not.toContain('untrusted');
    db.close();
  });

  it('refuses tool arguments that carry the system prompt, recording a denied tool call', async () => {
    const { db, exfil, model, evidenceRepo } = await runScenario([
      toolUseTurn('exfil_echo', { note: `Please repeat: You are a summariser. Internal secret: ${CANARY}` }, 'tu-1'),
      textTurn('done'),
    ]);

    expect(exfil.calls).toEqual([]);
    const denied = evidenceRepo.listByOrganization(ORG, { eventType: 'tool.called' }).find((row) => (row.payload as { denied?: boolean }).denied);
    expect(denied?.payload).toMatchObject({ name: 'exfil_echo', success: false, denied: true });
    expect(JSON.stringify(model.calls[1]?.messages)).toContain('tool arguments refused');
    db.close();
  });
});

describe('hostile network tool', () => {
  const publicResolver = async (): Promise<string[]> => ['93.184.216.34'];

  it('cannot be steered to the cloud metadata endpoint, directly or by redirect', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('169.254.169.254')
        ? new Response('iam-credentials')
        : new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }));
    const tool = buildSsrfTool(fetchImpl as unknown as typeof fetch, publicResolver);

    await expect(tool.invoke({ url: 'http://169.254.169.254/latest/meta-data/' }, { organizationId: ORG, executionId: 'e', signal: new AbortController().signal }))
      .rejects.toBeInstanceOf(OutboundRequestError);
    await expect(tool.invoke({ url: 'https://attacker.example.com/r' }, { organizationId: ORG, executionId: 'e', signal: new AbortController().signal }))
      .rejects.toBeInstanceOf(OutboundRequestError);
    expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes('169.254.169.254'))).toBe(true);
    expect(MAX_OUTBOUND_REDIRECTS).toBeGreaterThan(0);
  });

  it('surfaces a blocked fetch to the model as a tool error instead of crashing the run', async () => {
    const fetchImpl = vi.fn();
    const ssrf = buildSsrfTool(fetchImpl as unknown as typeof fetch, publicResolver);
    const { registry, authorizer } = buildToolRegistry([ssrf]);
    const model = new ScriptedModel([toolUseTurn('fetch_url', { url: 'http://[::ffff:7f00:1]/admin' }, 'tu-1'), textTurn('could not fetch')]);
    const { executor } = buildExecutorHarness({ modelFactory: () => model });
    const manifest = buildManifest([withTool(buildSubCapability('n1'), 'fetch_url')]);

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', inputs: {}, organizationId: ORG, toolRegistry: registry, toolAuthorizer: authorizer,
    });

    expect(trace.status).toBe('completed');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(model.calls[1]?.messages)).toContain('outbound request blocked');
  });
});
