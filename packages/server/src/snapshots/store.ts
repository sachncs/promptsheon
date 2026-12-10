import { readFile, readdir, unlink, writeFile, mkdir, rename } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Snapshot, Agent } from '@strands-agents/sdk';

/** Metadata of a stored agent snapshot: id, owning organization, agent, creation time and size in bytes. */
export interface SnapshotMeta {
  id: string;
  organizationId: string;
  agentId: string;
  createdAt: string;
  byteSize: number;
}

/** Metadata file of a snapshot; `organizationId` is absent from files written before snapshots were organization-scoped. */
const StoredSnapshotMetaSchema = z.object({
  organizationId: z.string().min(1).optional(),
  agentId: z.string(),
  createdAt: z.string(),
  byteSize: z.number().int().nonnegative(),
});

type StoredSnapshotMeta = Required<z.infer<typeof StoredSnapshotMetaSchema>>;

const METADATA_SUFFIX = '.meta.json';

/** Options of {@link SnapshotStore}. */
export interface SnapshotStoreOptions {
  /** Directory holding `<id>.json` snapshots and their `<id>.meta.json` metadata; omit to keep nothing. */
  storageDir?: string;
  /**
   * Organization that adopts snapshots stored before snapshots named their
   * organization. Set it only when exactly one organization exists; when
   * unset such snapshots stay invisible.
   */
  legacyOrganizationId?: string;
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
  private readonly legacyOrganizationId: string | undefined;

  constructor(opts: SnapshotStoreOptions) {
    this.storageDir = opts.storageDir ?? '';
    this.legacyOrganizationId = opts.legacyOrganizationId;
  }

  /** Creates the storage directory and assigns pre-tenancy snapshots to the legacy owner, if one is set. */
  async init(): Promise<void> {
    if (!this.storageDir) return;
    await mkdir(this.storageDir, { recursive: true });
    if (this.legacyOrganizationId === undefined) return;
    for (const file of await readdir(this.storageDir)) {
      if (!file.endsWith(METADATA_SUFFIX)) continue;
      const path = join(this.storageDir, file);
      const parsed = StoredSnapshotMetaSchema.safeParse(parseJson(await readFile(path, 'utf-8')));
      if (!parsed.success || parsed.data.organizationId !== undefined) continue;
      const adopted: StoredSnapshotMeta = { ...parsed.data, organizationId: this.legacyOrganizationId };
      await writeFile(`${path}.tmp`, JSON.stringify(adopted), 'utf-8');
      await rename(`${path}.tmp`, path);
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
      const metadataPath = join(this.storageDir, `${id}${METADATA_SUFFIX}`);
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
      unlink(join(this.storageDir, `${snapshotId}${METADATA_SUFFIX}`)),
    ]);
  }

  /** The organization's snapshots. */
  list(organizationId: string): SnapshotMeta[] {
    if (!this.storageDir) return [];
    // Synchronous dir read since the route exposes a synchronous list API.
    // Importing these functions from node:fs keeps this path valid in ESM.
    try {
      const files = readdirSync(this.storageDir).filter((f) => f.endsWith('.json') && !f.endsWith(METADATA_SUFFIX));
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

  /** The snapshot's metadata, or null when it is missing, malformed or names no organization. */
  private readMetadata(snapshotId: string): StoredSnapshotMeta | null {
    if (!this.storageDir) return null;
    let content: string;
    try {
      content = readFileSync(join(this.storageDir, `${snapshotId}${METADATA_SUFFIX}`), 'utf-8');
    } catch {
      return null;
    }
    const parsed = StoredSnapshotMetaSchema.safeParse(parseJson(content));
    if (!parsed.success) return null;
    const { organizationId, ...rest } = parsed.data;
    return organizationId === undefined ? null : { organizationId, ...rest };
  }
}

/** Parses JSON, yielding undefined for malformed text so the caller's schema rejects it. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
