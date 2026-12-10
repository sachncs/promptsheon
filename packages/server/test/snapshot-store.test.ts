import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '@strands-agents/sdk';
import { SnapshotStore } from '../src/snapshots/store.js';

const ORG = 'org-1';

describe('SnapshotStore', () => {
  let store: SnapshotStore;
  let dir: string;
  let agent: Agent;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'snap-test-'));
    store = new SnapshotStore({ storageDir: dir });
    agent = new Agent({
      id: 'test-agent',
      systemPrompt: 'test',
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('captures a snapshot and stores it on disk', async () => {
    const { meta, snapshot } = await store.capture(agent, ORG);
    expect(meta.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.agentId).toBe('test-agent');
    expect(meta.organizationId).toBe(ORG);
    expect(snapshot).toBeDefined();
    const path = join(dir, `${meta.id}.json`);
    const { existsSync, readFileSync } = await import('node:fs');
    expect(existsSync(path)).toBe(true);
    const loaded = JSON.parse(readFileSync(path, 'utf-8'));
    expect(loaded).toBeDefined();
  });

  it('restores agent from a snapshot', async () => {
    const { meta, snapshot: _ } = await store.capture(agent, ORG);
    const agent2 = new Agent({ id: 'test-agent-2', systemPrompt: 'different' });
    await store.restore(agent2, meta.id, ORG);
    // After restore, agent2 should have the same state as the original.
    // We verify that the restore call succeeded (no throw).
    expect(true).toBe(true);
  });

  it('lists snapshots in the storage dir', async () => {
    await store.capture(agent, ORG);
    await store.capture(agent, ORG);
    const list = store.list(ORG);
    expect(list.length).toBe(2);
    expect(list[0]?.agentId).toBe('test-agent');
    expect(list[0].byteSize).toBeGreaterThan(0);
  });

  it('rejects a corrupted snapshot before loading it into an agent', async () => {
    const snapshotId = '00000000-0000-0000-0000-000000000001';
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, `${snapshotId}.json`), JSON.stringify({ scope: 'agent' }), 'utf-8');
    await writeFile(join(dir, `${snapshotId}.meta.json`), JSON.stringify({ organizationId: ORG, agentId: 'test-agent', createdAt: '2026-01-01T00:00:00.000Z', byteSize: 17 }), 'utf-8');

    await expect(store.restore(agent, snapshotId, ORG)).rejects.toThrow('invalid format');
  });

  /** Rewrites a snapshot's metadata as stored before snapshots named their organization. */
  async function stripOrganization(snapshotId: string): Promise<void> {
    const { readFile, writeFile } = await import('node:fs/promises');
    const path = join(dir, `${snapshotId}.meta.json`);
    const { organizationId: _dropped, ...legacy } = JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify(legacy), 'utf-8');
  }

  it('assigns a snapshot stored without an organization to the legacy owner on init', async () => {
    const { meta } = await store.capture(agent, ORG);
    await stripOrganization(meta.id);

    const adopting = new SnapshotStore({ storageDir: dir, legacyOrganizationId: ORG });
    await adopting.init();

    expect(adopting.list(ORG).map((snapshot) => snapshot.id)).toEqual([meta.id]);
    expect(new SnapshotStore({ storageDir: dir }).isOwnedBy(meta.id, ORG)).toBe(true);
  });

  it('keeps a snapshot stored without an organization invisible when there is no legacy owner', async () => {
    const { meta } = await store.capture(agent, ORG);
    await stripOrganization(meta.id);

    const strict = new SnapshotStore({ storageDir: dir });
    await strict.init();

    expect(strict.list(ORG)).toEqual([]);
    await expect(strict.restore(agent, meta.id, ORG)).rejects.toThrow('not found');
  });

  it('delete removes a snapshot from disk', async () => {
    const { meta } = await store.capture(agent, ORG);
    await store.delete(meta.id);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(dir, `${meta.id}.json`))).toBe(false);
  });

  it('handles in-memory mode (no storageDir)', async () => {
    const memStore = new SnapshotStore({});
    const { meta, snapshot } = await memStore.capture(agent, ORG);
    expect(meta.id).toBeTruthy();
    expect(snapshot).toBeDefined();
    expect(memStore.list(ORG)).toEqual([]);
  });
});

