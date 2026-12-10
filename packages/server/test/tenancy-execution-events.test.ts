import { describe, it, expect, afterEach } from 'vitest';
import type { SseClient, SseEvent } from '@promptsheon/shared';
import { ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { SseHub } from '../src/sse/hub.js';
import { ExecutionSseStreamer } from '../src/sse/streamer.js';
import { buildManifest } from './helpers/manifest.js';
import { ScriptedAdapter } from './helpers/scripted-adapter.js';
import { adapterNode } from './helpers/executor-harness.js';
import { buildTestConfig } from './helpers/config.js';

class RecordingClient implements SseClient {
  readonly events: SseEvent[] = [];
  constructor(readonly id: string) {}
  send(event: SseEvent): void { this.events.push(event); }
  close(): void { /* nothing to release */ }
}

/** Minimal Fastify reply stand-in that collects the frames an SSE client writes. */
function replySink() {
  const chunks: string[] = [];
  return {
    raw: {
      writeHead: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => { chunks.push(chunk); return true; },
      end: () => undefined,
    },
    text: () => chunks.join(''),
  };
}

const blockSecret = { type: 'blocklist' as const, config: { terms: ['secret'] }, enabled: true, onFailure: 'block' as const };

describe('execution events reach only the organization that owns the run', () => {
  let hub: SseHub;
  afterEach(() => hub.destroy());

  function startRun(steps: Array<{ text: string }>) {
    hub = new SseHub();
    const executor = new ManifestGraphExecutor({ config: buildTestConfig(), hub, modelAdapter: new ScriptedAdapter(steps) });
    const sink = replySink();
    const streamer = new ExecutionSseStreamer(sink as never, hub, 'org-a', 'exec-a');
    const orgB = new RecordingClient('org-b');
    hub.subscribe('org-b', orgB);
    streamer.open();
    return { executor, sink, streamer, orgB };
  }

  it('streams a run\'s frames to its organization and none to another organization', async () => {
    const { executor, sink, streamer, orgB } = startRun([{ text: 'hello' }]);

    const trace = await executor.execute('hash', buildManifest([adapterNode('a')]), { executionId: 'exec-a', inputs: {}, organizationId: 'org-a' });
    streamer.close();

    expect(trace.status).toBe('completed');
    for (const frame of ['execution_start', 'node_start', 'node_complete', 'execution_complete', 'done']) {
      expect(sink.text()).toContain(`"event":"${frame}"`);
    }
    expect(orgB.events).toHaveLength(0);
  });

  it('streams a guardrail block of the run to its organization only', async () => {
    const { executor, sink, streamer, orgB } = startRun([{ text: 'unused' }]);
    const manifest = buildManifest([adapterNode('a', { preGuardrails: [blockSecret] })]);

    await executor.execute('hash', manifest, { executionId: 'exec-a', inputs: { q: 'tell me the secret' }, organizationId: 'org-a' });
    streamer.close();

    expect(sink.text()).toContain('guardrail_block');
    expect(orgB.events).toHaveLength(0);
  });
});
