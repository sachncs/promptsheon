import { readFile, unlink, writeFile, mkdir, rename } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Snapshot, Agent } from '@strands-agents/sdk';

/** Metadata of a stored agent snapshot: id, owning organization, agent, creation time and size in bytes. */
export interface SnapshotMeta {
  id: string;
  organizationId: string;
  agentId: string;
  createdAt: string;
  byteSize: number;
}

interface StoredSnapshotMeta {
  organizationId: string;
  agentId: string;
  createdAt: string;
  byteSize: number;
}

function isSnapshot(value: unknown): value is Snapshot {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.scope === 'agent' || candidate.scope === 'multiAgent')
    && typeof candidate.schemaVersion === 'string'
    && typeof candidate.createdAt === 'string'
    && typeof candidate.data === 'object'
    && candidate.data !== null
    && typeof candidate.appData === 'object'
    && candidate.appData !== null
  );
}

/** Raised when a snapshot does not exist in the requesting organization. */
export class SnapshotNotFoundError extends Error {
  constructor(snapshotId: string) {
    super(`snapshot ${snapshotId} not found`);
    this.name = 'SnapshotNotFoundError';
  }
}

/**
 * Persist Strands Agent snapshots to disk.
 * Snapshots are JSON-serializable and can be round-tripped.
 *
 * Every snapshot belongs to the organization that captured it; listing and
 * restoring are scoped by organization, and a snapshot whose metadata names no
 * organization is invisible to everyone.
 */
export class SnapshotStore {
  private storageDir: string;

  constructor(opts: { storageDir?: string }) {
    this.storageDir = opts.storageDir ?? '';
  }

  async init(): Promise<void> {
    if (this.storageDir) {
      await mkdir(this.storageDir, { recursive: true });
    }
  }

  /**
   * Capture a snapshot from an agent. Returns the meta + the snapshot
   * object (so callers can re-load it without re-reading disk).
   */
  async capture(agent: Agent, organizationId: string): Promise<{ meta: SnapshotMeta; snapshot: Snapshot }> {
    const snapshot = agent.takeSnapshot({ preset: 'session' });
    const id = randomUUID();
    const json = JSON.stringify(snapshot);
    const meta: SnapshotMeta = {
      id,
      organizationId,
      agentId: agent.id,
      createdAt: new Date().toISOString(),
      byteSize: json.length,
    };
    if (this.storageDir) {
      const snapshotPath = join(this.storageDir, `${id}.json`);
      const metadataPath = join(this.storageDir, `${id}.meta.json`);
      const temporarySnapshotPath = `${snapshotPath}.tmp`;
      const temporaryMetadataPath = `${metadataPath}.tmp`;
      await writeFile(temporarySnapshotPath, json, 'utf-8');
      await writeFile(temporaryMetadataPath, JSON.stringify({
        organizationId: meta.organizationId,
        agentId: meta.agentId,
        createdAt: meta.createdAt,
        byteSize: meta.byteSize,
      } satisfies StoredSnapshotMeta), 'utf-8');
      await rename(temporarySnapshotPath, snapshotPath);
      await rename(temporaryMetadataPath, metadataPath);
    }
    return { meta, snapshot };
  }

  /** Whether snapshot `snapshotId` exists and belongs to the organization. */
  isOwnedBy(snapshotId: string, organizationId: string): boolean {
    return this.readMetadata(snapshotId)?.organizationId === organizationId;
  }

  /**
   * Restore an agent from the organization's stored snapshot.
   *
   * @throws SnapshotNotFoundError when the snapshot does not exist in that organization.
   */
  async restore(agent: Agent, snapshotId: string, organizationId: string): Promise<Snapshot> {
    if (!this.storageDir) {
      throw new Error('SnapshotStore not configured with storageDir');
    }
    if (!this.isOwnedBy(snapshotId, organizationId)) throw new SnapshotNotFoundError(snapshotId);
    const json = await readFile(join(this.storageDir, `${snapshotId}.json`), 'utf-8');
    const parsed: unknown = JSON.parse(json);
    if (!isSnapshot(parsed)) throw new Error('Stored snapshot has an invalid format');
    const snapshot = parsed;
    agent.loadSnapshot(snapshot);
    return snapshot;
  }

  async delete(snapshotId: string): Promise<void> {
    if (!this.storageDir) return;
    await Promise.allSettled([
      unlink(join(this.storageDir, `${snapshotId}.json`)),
      unlink(join(this.storageDir, `${snapshotId}.meta.json`)),
    ]);
  }

  /** The organization's snapshots. */
  list(organizationId: string): SnapshotMeta[] {
    if (!this.storageDir) return [];
    // Synchronous dir read since the route exposes a synchronous list API.
    // Importing these functions from node:fs keeps this path valid in ESM.
    try {
      const files = readdirSync(this.storageDir).filter((f) => f.endsWith('.json') && !f.endsWith('.meta.json'));
      return files.flatMap((f) => {
        const id = f.slice(0, -'.json'.length);
        const metadata = this.readMetadata(id);
        if (metadata?.organizationId !== organizationId) return [];
        return [{ id, ...metadata }];
      });
    } catch {
      return [];
    }
  }

  private readMetadata(snapshotId: string): StoredSnapshotMeta | null {
    if (!this.storageDir) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(this.storageDir, `${snapshotId}.meta.json`), 'utf-8'));
      if (!isStoredSnapshotMeta(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }
}

function isStoredSnapshotMeta(value: unknown): value is StoredSnapshotMeta {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.organizationId === 'string'
    && candidate.organizationId.length > 0
    && typeof candidate.agentId === 'string'
    && typeof candidate.createdAt === 'string'
    && typeof candidate.byteSize === 'number'
    && Number.isSafeInteger(candidate.byteSize)
    && candidate.byteSize >= 0;
}
