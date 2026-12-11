import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { Manifest, SubCapabilityManifest } from '@promptsheon/shared';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, DEFAULT_NODE_TIMEOUT_MS, NotFoundError } from '@promptsheon/shared';

/**
 * Compute deterministic SHA-256 hash of a Manifest DAG.
 * Used as the CAS content-address. Stable across runs.
 */
export function computeManifestHash(manifest: Manifest): string {
  return computeJsonObjectHash(manifest);
}

/** Compute a content hash from a JSON-encoded manifest object. */
export function computeManifestHashFromJson(manifestJson: string): string {
  const parsed: unknown = JSON.parse(manifestJson);
  if (!isJsonObject(parsed)) throw new Error('manifest must be a JSON object');
  return computeJsonObjectHash(parsed);
}

function computeJsonObjectHash(value: object): string {
  const normalized = JSON.stringify(sortJson(value));
  return createHash('sha256').update(normalized).digest('hex');
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortJson(nested)]),
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * ManifestRepo persists manifests in manifest_dag, one row per
 * (organization, content hash). Every read and write names the
 * organization, so identical content stored by two organizations is two
 * rows with separate approvals that never interact.
 */
export class ManifestRepo {
  constructor(private db: Database.Database) {}

  /**
   * Compute the SHA-256 hash of a stored manifest JSON blob. Used by
   * the release activation gate to look up approval state.
   * Parses the stored JSON and re-uses the module hashing algorithm
   * (key-sorted) so both call paths produce the same hash.
   */
  computeManifestHash(manifestJson: string): string {
    return computeManifestHashFromJson(manifestJson);
  }

  /** The manifest `organizationId` stores under `hash`, or null. */
  findByHashInOrg(hash: string, organizationId: string): Manifest | null {
    const dag = this.db
      .prepare('SELECT manifest_json FROM manifest_dag WHERE manifest_hash = ? AND organization_id = ?')
      .get(hash, organizationId) as { manifest_json: string } | undefined;
    return dag ? parseManifest(dag.manifest_json) : null;
  }

  /** The newest capability version of `organizationId` whose manifest is `hash`, or null. */
  findCapabilityVersionIdInOrg(hash: string, organizationId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT v.id FROM capability_versions v
         JOIN capabilities c ON c.id = v.capability_id
         JOIN projects p ON p.id = c.project_id
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE v.manifest_hash = ? AND w.org_id = ?
         ORDER BY v.version DESC LIMIT 1`,
      )
      .get(hash, organizationId) as { id?: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * Register a manifest of `organizationId` from its verified JSON and hash,
   * e.g. after the version-create or release-create endpoints receive a
   * payload. Callers must have verified that `capabilityId` belongs to the
   * organization. Registering content the organization already stores is a
   * no-op except that a draft without a capability is attached to
   * `capabilityId`; a manifest never moves between capabilities or
   * organizations, and its content never changes.
   */
  registerFromRaw(opts: {
    organizationId: string;
    capabilityId: string;
    version: number;
    manifestHash: string;
    manifestJson: string;
    goal?: string;
    createdBy?: string;
  }): void {
    this.db.prepare(`
      INSERT INTO manifest_dag (
        id, organization_id, capability_id, version, manifest_hash, parent_manifest_hash,
        goal, goal_metrics, manifest_json, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, '{}', ?, ?, ?)
      ON CONFLICT(organization_id, manifest_hash) DO UPDATE SET
        capability_id = COALESCE(manifest_dag.capability_id, excluded.capability_id)
    `).run(
      crypto.randomUUID(),
      opts.organizationId,
      opts.capabilityId,
      opts.version,
      opts.manifestHash,
      opts.goal ?? '',
      opts.manifestJson,
      opts.createdBy ?? '',
      new Date().toISOString(),
    );
  }

  /**
   * Store `manifest` for `organizationId` and return its content hash, or
   * null when `manifest.metadata.capabilityId` names a capability the
   * organization does not own. A manifest without a capability is stored as
   * the organization's draft. Storing content the organization already holds
   * returns the same hash and changes nothing.
   */
  create(manifest: Manifest, organizationId: string, opts: { goal?: string; parentManifestHash?: string | null; createdBy: string }): string | null {
    const named = manifest.metadata['capabilityId'];
    const capabilityId = typeof named === 'string' && named !== '' && named !== 'unknown' ? named : null;
    if (capabilityId !== null && !this.capabilityBelongsToOrg(capabilityId, organizationId)) return null;
    const manifestHash = computeManifestHash(manifest);
    this.db.prepare(`
      INSERT INTO manifest_dag (id, organization_id, capability_id, version, manifest_hash, parent_manifest_hash, goal, goal_metrics, manifest_json, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)
      ON CONFLICT(organization_id, manifest_hash) DO NOTHING
    `).run(
      crypto.randomUUID(),
      organizationId,
      capabilityId,
      manifest.version,
      manifestHash,
      opts.parentManifestHash ?? null,
      opts.goal ?? '',
      JSON.stringify(manifest),
      opts.createdBy,
      new Date().toISOString(),
    );
    return manifestHash;
  }

  private capabilityBelongsToOrg(capabilityId: string, organizationId: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM capabilities c
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE c.id = ? AND w.org_id = ?
    `).get(capabilityId, organizationId) !== undefined;
  }

  /**
   * Record `userId`'s maker-checker vote on the manifest `organizationId`
   * stores under `manifestHash`. Idempotent per voter: re-voting overwrites
   * the prior vote. Throws NotFoundError when the organization has no such
   * manifest.
   */
  upsertApproval(manifestHash: string, organizationId: string, userId: string, vote: 'approve' | 'reject', comment = ''): void {
    const dag = this.db
      .prepare('SELECT id FROM manifest_dag WHERE manifest_hash = ? AND organization_id = ?')
      .get(manifestHash, organizationId) as { id: string } | undefined;
    if (!dag) throw new NotFoundError('manifest', manifestHash);
    this.db.prepare(`
      INSERT INTO manifest_approvals (id, manifest_id, user_id, vote, comment, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(manifest_id, user_id) DO UPDATE SET vote = excluded.vote, comment = excluded.comment
    `).run(crypto.randomUUID(), dag.id, userId, vote, comment, new Date().toISOString());
  }

  /** Votes on the manifest `organizationId` stores under `manifestHash`; none when it has no such manifest. */
  findApprovals(manifestHash: string, organizationId: string): Array<{ userId: string; vote: string; comment: string; createdAt: string }> {
    const rows = this.db.prepare(`
      SELECT a.user_id, a.vote, a.comment, a.created_at FROM manifest_approvals a
      JOIN manifest_dag md ON md.id = a.manifest_id
      WHERE md.manifest_hash = ? AND md.organization_id = ?
    `).all(manifestHash, organizationId) as Array<{ user_id: string; vote: string; comment: string; created_at: string }>;
    return rows.map((r) => ({ userId: r.user_id, vote: r.vote, comment: r.comment, createdAt: r.created_at }));
  }

  /** Distinct approving voters on the manifest `organizationId` stores under `manifestHash`. */
  countDistinctApprovers(manifestHash: string, organizationId: string): number {
    const result = this.db.prepare(`
      SELECT COUNT(DISTINCT a.user_id) AS c FROM manifest_approvals a
      JOIN manifest_dag md ON md.id = a.manifest_id
      WHERE md.manifest_hash = ? AND md.organization_id = ? AND a.vote = 'approve'
    `).get(manifestHash, organizationId) as { c: number };
    return result.c;
  }

  /**
   * Record a node execution (used by ManifestGraphExecutor in Phase 3).
   */
  recordNodeRun(run: {
    manifestHash: string;
    nodeId: string;
    executionId?: string;
    startedAt: string;
    endedAt?: string;
    latencyMs?: number;
    costUsd?: number;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    error?: string;
    status?: string;
  }): string {
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO node_runs (id, manifest_hash, node_id, execution_id, started_at, ended_at, latency_ms, cost_usd, prompt_tokens, completion_tokens, total_tokens, error, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      run.manifestHash,
      run.nodeId,
      run.executionId ?? null,
      run.startedAt,
      run.endedAt ?? null,
      run.latencyMs !== undefined ? String(run.latencyMs) : null,
      run.costUsd ?? 0,
      run.promptTokens ?? 0,
      run.completionTokens ?? 0,
      run.totalTokens ?? 0,
      run.error ?? '',
      run.status ?? 'pending',
    );
    return id;
  }

  /**
   * Idempotent cutover: ensure all existing capability_versions have a
   * corresponding manifest_dag entry. Single-node fallback Manifest.
   */
  ensureCutover(opts: { createdBy: string }): CutoverReport {
    const existing = this.db.prepare(`
      SELECT cv.id, cv.capability_id, cv.version, cv.manifest, c.name, c.description, w.org_id AS organization_id
      FROM capability_versions cv
      JOIN capabilities c ON c.id = cv.capability_id
      JOIN projects p ON p.id = c.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE cv.manifest_hash IS NULL OR cv.manifest_hash = ''
    `).all() as LegacyVersionRow[];

    const report: CutoverReport = { scanned: 0, migrated: 0, skipped: 0, errors: [] };
    for (const row of existing) {
      report.scanned++;
      try {
        this.migrateLegacyVersion(row, opts.createdBy);
        report.migrated++;
      } catch (e) {
        report.errors.push({ id: row.id, error: String(e) });
        report.skipped++;
      }
    }
    return report;
  }

  private migrateLegacyVersion(row: LegacyVersionRow, createdBy: string): void {
    let legacy: Record<string, unknown>;
    try {
      legacy = JSON.parse(row.manifest) as Record<string, unknown>;
    } catch {
      legacy = { systemPrompt: '' };
    }
    const systemPrompt = typeof legacy['systemPrompt'] === 'string' ? legacy['systemPrompt'] : '';

    const nodeId = 'root';
    const node: SubCapabilityManifest = {
      id: nodeId,
      name: row.name,
      description: row.description,
      goal: `Execute ${row.name}`,
      manifest: {
        id: `${row.id}-leaf`,
        version: 1,
        prompt: { systemPrompt, userTemplate: '{{input}}' },
        model: {
          provider: typeof legacy['provider'] === 'string' ? legacy['provider'] as string : DEFAULT_LLM_PROVIDER,
          modelId: typeof legacy['model'] === 'string' ? legacy['model'] as string : DEFAULT_LLM_MODEL,
          temperature: typeof legacy['temperature'] === 'number' ? legacy['temperature'] as number : 0.7,
          maxTokens: typeof legacy['maxTokens'] === 'number' ? legacy['maxTokens'] as number : 4096,
        },
        runtime: {
          timeoutMs: 30000,
          nodeTimeoutMs: DEFAULT_NODE_TIMEOUT_MS,
          totalTimeoutMs: 300000,
          maxRetries: 3,
          canaryPercent: 0,
          concurrencyLimit: 10,
        },
        context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
        memory: { enabled: false, type: 'stateless' },
        guardrails: { pre: [], post: [] },
        tools: [],
        mcpServers: [],
        evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
        nodes: [],
        edges: [],
        metadata: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      dependsOn: [],
      preGuardrails: [],
      postGuardrails: [],
      observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
      hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false },
      retry: { kind: 'exponential', maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10000 },
      conversationManager: { kind: 'sliding-window', windowSize: 20 },
      state: { enabled: false, type: 'stateless' },
      limits: {},
    };

    const manifest: Manifest = {
      id: row.id,
      version: row.version,
      prompt: { systemPrompt, userTemplate: '{{input}}' },
      model: node.manifest.model,
      runtime: node.manifest.runtime,
      context: node.manifest.context,
      memory: node.manifest.memory,
      guardrails: node.manifest.guardrails,
      tools: node.manifest.tools,
      mcpServers: node.manifest.mcpServers,
      evaluation: node.manifest.evaluation,
      nodes: [node],
      edges: [],
      metadata: { capabilityId: row.capability_id },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.db.transaction(() => {
      const manifestHash = this.create(manifest, row.organization_id, { goal: node.goal, createdBy });
      if (manifestHash === null) throw new Error(`capability ${row.capability_id} is not in organization ${row.organization_id}`);
      this.db.prepare('UPDATE capability_versions SET manifest_hash = ? WHERE id = ?')
        .run(manifestHash, row.id);
    })();
  }

}

/** A capability version that predates manifest_dag, with its owning organization. */
interface LegacyVersionRow {
  id: string;
  capability_id: string;
  version: number;
  manifest: string;
  name: string;
  description: string;
  organization_id: string;
}

/** Reads a manifest stored by this repository; manifest_json is its only source. */
function parseManifest(manifestJson: string): Manifest {
  return JSON.parse(manifestJson) as Manifest;
}

/** Counts of manifests scanned, migrated, skipped and failed by a cutover run. */
export interface CutoverReport {
  scanned: number;
  migrated: number;
  skipped: number;
  errors: Array<{ id: string; error: string }>;
}
