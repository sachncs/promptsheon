import type { Capability, CapabilityRepoBinding, CapabilityVersion, Manifest, RepositoryPathBinding } from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import type { BranchRepo } from '../repos/branch.js';
import type { CapabilityBindingRepo } from '../repos/capability-binding.js';
import type { CapabilityRepo } from '../repos/capability.js';
import type { CommitRepo } from '../repos/commit.js';
import { computeManifestHash, type ManifestRepo } from '../repos/manifest.js';
import type { PromptScanRepo } from '../repos/prompt-scan.js';
import type { RepoStore, TreeEntries } from '../repos/repo-store.js';
import type { VersionRepo } from '../repos/version.js';
import { normalizePath } from '../repo/path.js';
import { intakeRefusalSentence, takeInManifest, type ManifestSecurity } from './manifest-intake.js';
import type { RepositoryService } from './repository-service.js';

/** The largest bound file a capability takes a version from; a manifest or prompt past this is refused. */
export const MAX_BOUND_FILE_BYTES = 512 * 1024;

/** A bound file a branch move would change, and the manifest the capability would take from it. */
export interface BoundFileChange {
  capabilityId: string;
  capabilityName: string;
  path: string;
  manifest: Manifest;
  manifestHash: string;
  security: ManifestSecurity;
  /** True when the manifest is the capability's newest version already, so no version is made. */
  unchanged: boolean;
}

/** A bound file a branch move would leave the capability unable to take, and why, in one sentence. */
export interface BoundFileRefusal {
  capabilityId: string;
  capabilityName: string;
  path: string;
  message: string;
}

/**
 * What moving one branch onto a new tree does to the capabilities bound to its files. Only bound
 * files whose content changes appear. A plan with refusals must not be applied: the move that
 * would make it is refused instead, so a branch never holds a bound file its capability cannot run.
 */
export interface CapabilitySyncPlan {
  organizationId: string;
  repositoryId: string;
  branch: string;
  changes: BoundFileChange[];
  refusals: BoundFileRefusal[];
}

/** The commit a plan is applied for, who moved the branch, and the merge request that did, if any. */
export interface SyncContext {
  commitOid: string;
  actorId: string;
  mergeRequestId?: string;
}

/** A version a sync made. */
export interface SyncedVersion {
  capabilityId: string;
  path: string;
  version: CapabilityVersion;
}

/** Why binding was refused, as an HTTP status, an error code and a sentence. */
export interface BindingRefusal {
  status: 404 | 409 | 422;
  code: string;
  message: string;
}

/** A created binding and the version it made from the bound file, if its content was new. */
export interface BindingCreated {
  binding: CapabilityRepoBinding;
  version: CapabilityVersion | null;
}

/** Collaborators of {@link CapabilityBindingService}. */
export interface CapabilityBindingDeps {
  bindings: CapabilityBindingRepo;
  capabilities: Pick<CapabilityRepo, 'findByIdInOrg'>;
  versions: Pick<VersionRepo, 'findByCapabilityIdInOrg' | 'createInOrg'>;
  manifests: Pick<ManifestRepo, 'create'>;
  promptScans?: Pick<PromptScanRepo, 'record'>;
  repositories: Pick<RepositoryService, 'get'>;
  branches: Pick<BranchRepo, 'findByName'>;
  commits: Pick<CommitRepo, 'findInRepository'>;
  repoStore: Pick<RepoStore, 'committedTree' | 'readBlob'>;
  audit: Pick<AuditChain, 'append'>;
  /** Runs `work` in one database transaction (a savepoint inside a caller's). */
  atomically: <T>(work: () => T) => T;
}

/** The bound file of a manifest, as opposed to one that holds only the system prompt. */
function holdsWholeManifest(path: string): boolean {
  return path.toLowerCase().endsWith('.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Binds capabilities to repository files and keeps them in step: one version system for prompts.
 *
 * A capability bound to `path` of `branch` takes its next version from that file whenever the
 * branch moves onto a tree where the file changed, by merge or by direct commit. The content goes
 * through {@link takeInManifest}, the gate `POST /api/manifests` uses. A `.json` file holds the
 * whole manifest; any other file holds the system prompt, applied to the capability's newest
 * version. Moves are checked before they happen ({@link planSync}), so a change whose bound file
 * would not validate or would fail the security scan is refused with the reason, and the branch
 * stays where it was. Every read and write is scoped to one organization.
 */
export class CapabilityBindingService {
  constructor(private readonly deps: CapabilityBindingDeps) {}

  /** The organization's capability's binding: undefined when there is no such capability, null when it is unbound. */
  bindingOf(capabilityId: string, organizationId: string): CapabilityRepoBinding | null | undefined {
    if (!this.deps.capabilities.findByIdInOrg(capabilityId, organizationId)) return undefined;
    return this.deps.bindings.findByCapabilityInOrg(capabilityId, organizationId);
  }

  /** The paths of the organization's repository that drive a capability, or null when there is no such repository. */
  pathsOf(repositoryId: string, organizationId: string): RepositoryPathBinding[] | null {
    if (!this.deps.repositories.get(repositoryId, organizationId)) return null;
    return this.deps.bindings.listForRepositoryInOrg(repositoryId, organizationId);
  }

  /**
   * Binds the organization's capability to `path` of `branch` of one of its repositories, and makes
   * the capability's next version from that file as it is in the branch's newest commit (unless
   * the newest version holds that content already). The file must exist there and pass the
   * manifest gate; otherwise nothing is bound. Audited as `capability.repo_bind`.
   */
  bind(
    input: { capabilityId: string; repositoryId: string; branch: string; path: string },
    organizationId: string,
    actorId: string,
  ): BindingCreated | BindingRefusal {
    const capability = this.deps.capabilities.findByIdInOrg(input.capabilityId, organizationId);
    if (!capability) return { status: 404, code: 'NOT_FOUND', message: 'capability not found' };
    const repository = this.deps.repositories.get(input.repositoryId, organizationId);
    if (!repository) return { status: 404, code: 'NOT_FOUND', message: 'repository not found' };
    let path: string;
    try {
      path = normalizePath(input.path);
    } catch {
      path = '';
    }
    if (path === '') return { status: 422, code: 'INVALID_PATH', message: `'${input.path}' is not a file path inside the repository` };
    const branch = this.deps.branches.findByName(repository.id, input.branch);
    if (!branch) return { status: 404, code: 'NOT_FOUND', message: `branch '${input.branch}' does not exist` };
    const head = branch.headCommitOid ? this.deps.commits.findInRepository(repository.id, branch.headCommitOid) : null;
    if (!head) {
      return { status: 422, code: 'BRANCH_HAS_NO_COMMITS', message: `branch '${branch.name}' has no commits yet; commit ${path} to it first` };
    }
    const tree = this.deps.repoStore.committedTree(head);
    if (!tree) {
      return { status: 409, code: 'COMMIT_TREE_UNAVAILABLE', message: `the files of the newest commit of '${branch.name}' were not recorded; commit again, then bind` };
    }
    const blobOid = tree[path];
    if (blobOid === undefined) {
      return { status: 422, code: 'PATH_NOT_ON_BRANCH', message: `${path} is not in the newest commit of '${branch.name}'; commit it there first` };
    }
    const existing = this.deps.bindings.findByCapabilityInOrg(capability.id, organizationId);
    if (existing) {
      return {
        status: 409,
        code: 'CAPABILITY_ALREADY_BOUND',
        message: `this capability is already bound to ${existing.repositoryName}/${existing.path} on ${existing.branch}; unbind it first`,
      };
    }
    const prepared = this.prepare(capability, path, blobOid, organizationId);
    if ('message' in prepared) return { status: 422, code: 'CAPABILITY_SYNC_FAILED', message: prepared.message };

    const outcome = this.deps.atomically((): BindingCreated | BindingRefusal => {
      const conflict = this.deps.bindings.create({ capabilityId: capability.id, repositoryId: repository.id, branch: branch.name, path, createdBy: actorId });
      if (conflict === 'path-bound') {
        return { status: 409, code: 'PATH_ALREADY_BOUND', message: `${path} on '${branch.name}' already drives another capability` };
      }
      if (conflict === 'capability-bound') {
        return { status: 409, code: 'CAPABILITY_ALREADY_BOUND', message: 'this capability is already bound; unbind it first' };
      }
      this.deps.audit.append({
        userId: actorId,
        action: 'capability.repo_bind',
        resource: 'capability',
        details: JSON.stringify({ repositoryId: repository.id, repositoryName: repository.name, branch: branch.name, path, commitOid: head.oid }),
        resourceKind: 'capability',
        resourceId: capability.id,
        organizationId,
      });
      // A version made from the file is audited after the binding, as `capability.repo_sync`.
      const [synced] = this.applyChanges(
        { organizationId, repositoryId: repository.id, branch: branch.name, changes: [prepared], refusals: [] },
        { commitOid: head.oid, actorId },
      );
      const binding = this.deps.bindings.findByCapabilityInOrg(capability.id, organizationId);
      if (!binding) throw new Error(`binding of capability ${capability.id} vanished inside its own write`);
      return { binding, version: synced?.version ?? null };
    });
    return outcome;
  }

  /**
   * Removes the organization's capability's binding, returning it, or null when it has none.
   * Its versions keep their source. Audited as `capability.repo_unbind`.
   */
  unbind(capabilityId: string, organizationId: string, actorId: string): CapabilityRepoBinding | null {
    return this.deps.atomically(() => {
      const binding = this.deps.bindings.findByCapabilityInOrg(capabilityId, organizationId);
      if (!binding || !this.deps.bindings.delete(capabilityId)) return null;
      this.deps.audit.append({
        userId: actorId,
        action: 'capability.repo_unbind',
        resource: 'capability',
        details: JSON.stringify({ repositoryId: binding.repositoryId, repositoryName: binding.repositoryName, branch: binding.branch, path: binding.path }),
        resourceKind: 'capability',
        resourceId: capabilityId,
        organizationId,
      });
      return binding;
    });
  }

  /**
   * What moving `branch` of the organization's repository from tree `before` onto tree `after`
   * does to the capabilities bound to its files. `before` is null when the branch's current files
   * cannot be read; then every bound file counts as changed. A bound file the move deletes is
   * refused: its capability would be left driven by nothing.
   */
  planSync(input: { organizationId: string; repositoryId: string; branch: string; before: TreeEntries | null; after: TreeEntries }): CapabilitySyncPlan {
    const plan: CapabilitySyncPlan = { organizationId: input.organizationId, repositoryId: input.repositoryId, branch: input.branch, changes: [], refusals: [] };
    for (const bound of this.deps.bindings.listForBranchInOrg(input.repositoryId, input.branch, input.organizationId)) {
      const blobOid = input.after[bound.path];
      if (input.before !== null && input.before[bound.path] === blobOid) continue;
      const capability = { id: bound.capabilityId, name: bound.capabilityName };
      if (blobOid === undefined) {
        plan.refusals.push({
          capabilityId: capability.id,
          capabilityName: capability.name,
          path: bound.path,
          message: `${bound.path} drives capability "${capability.name}", and this change deletes it; keep the file, or unbind the capability first.`,
        });
        continue;
      }
      const prepared = this.prepare(capability, bound.path, blobOid, input.organizationId);
      if ('message' in prepared) plan.refusals.push(prepared);
      else plan.changes.push(prepared);
    }
    return plan;
  }

  /**
   * Makes the versions a refusal-free plan calls for, once the branch has moved onto
   * `context.commitOid`: one per changed bound file whose manifest is not already the capability's
   * newest version, recording the commit and path it came from. Must run inside the transaction
   * that moves the branch, so the move and its versions are kept or lost together. Each version is
   * registered as a manifest, its scan recorded, and audited as `capability.repo_sync`.
   */
  applySync(plan: CapabilitySyncPlan, context: SyncContext): SyncedVersion[] {
    if (plan.refusals.length > 0) throw new Error('a capability sync plan with refusals cannot be applied');
    return this.applyChanges(plan, context);
  }

  /**
   * Runs `commit`, which pins a branch's staged files and moves the branch onto the new commit, and
   * applies `plan` for that commit, in one transaction: the commit and its versions are kept or
   * lost together.
   */
  commitWithSync<T extends { oid: string }>(plan: CapabilitySyncPlan, actorId: string, commit: () => T): T {
    return this.deps.atomically(() => {
      const created = commit();
      this.applySync(plan, { commitOid: created.oid, actorId });
      return created;
    });
  }

  private applyChanges(plan: CapabilitySyncPlan, context: SyncContext): SyncedVersion[] {
    const synced: SyncedVersion[] = [];
    for (const change of plan.changes) {
      const existing = this.deps.versions.findByCapabilityIdInOrg(change.capabilityId, plan.organizationId);
      const newest = existing[0];
      if (newest && newest.manifestHash === change.manifestHash) {
        this.deps.bindings.recordSync(change.capabilityId, context.commitOid, newest.id);
        continue;
      }
      const nextVersion = existing.reduce((highest, version) => Math.max(highest, version.version), 0) + 1;
      const storedHash = this.deps.manifests.create(change.manifest, plan.organizationId, { createdBy: context.actorId });
      if (storedHash !== change.manifestHash) throw new Error('the stored manifest hash differs from the computed one');
      const version = this.deps.versions.createInOrg(
        {
          capabilityId: change.capabilityId,
          version: nextVersion,
          manifest: JSON.stringify(change.manifest),
          manifestHash: change.manifestHash,
          createdBy: context.actorId,
          source: { repositoryId: plan.repositoryId, commitOid: context.commitOid, path: change.path },
        },
        plan.organizationId,
      );
      if (!version) throw new Error(`capability ${change.capabilityId} vanished while syncing its bound file`);
      this.deps.promptScans?.record({
        organizationId: plan.organizationId,
        actorId: context.actorId,
        resourceKind: 'manifest',
        resourceId: change.manifestHash,
        verdict: change.security.verdict,
        findings: change.security.findings,
      });
      this.deps.bindings.recordSync(change.capabilityId, context.commitOid, version.id);
      this.deps.audit.append({
        userId: context.actorId,
        action: 'capability.repo_sync',
        resource: 'capability',
        details: JSON.stringify({
          repositoryId: plan.repositoryId,
          branch: plan.branch,
          path: change.path,
          commitOid: context.commitOid,
          mergeRequestId: context.mergeRequestId ?? null,
          versionId: version.id,
          version: version.version,
        }),
        resourceKind: 'capability',
        resourceId: change.capabilityId,
        organizationId: plan.organizationId,
      });
      synced.push({ capabilityId: change.capabilityId, path: change.path, version });
    }
    return synced;
  }

  /** The manifest `capability` would take from blob `blobOid` at `path`, or why it cannot take it. */
  private prepare(capability: Pick<Capability, 'id' | 'name'>, path: string, blobOid: string, organizationId: string): BoundFileChange | BoundFileRefusal {
    const refuse = (reason: string): BoundFileRefusal => ({
      capabilityId: capability.id,
      capabilityName: capability.name,
      path,
      message: `${path} drives capability "${capability.name}", but ${reason}.`,
    });
    const blob = this.deps.repoStore.readBlob(blobOid, MAX_BOUND_FILE_BYTES);
    if (!blob) return refuse('its content is missing from the repository');
    if (blob.content === null) return refuse(`it is ${blob.size} bytes, past the ${MAX_BOUND_FILE_BYTES}-byte limit`);
    const text = blob.content.toString('utf-8');
    const newest = this.deps.versions.findByCapabilityIdInOrg(capability.id, organizationId)[0] ?? null;

    let body: Record<string, unknown>;
    if (holdsWholeManifest(path)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return refuse(`it is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
      }
      if (!isRecord(parsed)) return refuse('it is not a JSON object');
      const metadata = isRecord(parsed['metadata']) ? parsed['metadata'] : {};
      const named = metadata['capabilityId'];
      if (typeof named === 'string' && named !== '' && named !== 'unknown' && named !== capability.id) {
        return refuse(`it names capability ${named} in metadata.capabilityId; remove that, or set it to ${capability.id}`);
      }
      body = { ...parsed, metadata: { ...metadata, capabilityId: capability.id } };
    } else {
      if (text.trim() === '') return refuse('it is empty; a prompt file holds the system prompt');
      if (!newest) return refuse('the capability has no version to apply a prompt to; bind a .json manifest, or create a first version');
      let base: unknown;
      try {
        base = JSON.parse(newest.manifest);
      } catch {
        base = null;
      }
      if (!isRecord(base)) return refuse(`its newest version v${newest.version} holds no readable manifest to apply the prompt to`);
      const prompt = isRecord(base['prompt']) ? base['prompt'] : {};
      const metadata = isRecord(base['metadata']) ? base['metadata'] : {};
      body = { ...base, prompt: { ...prompt, systemPrompt: text }, metadata: { ...metadata, capabilityId: capability.id } };
    }

    const intake = takeInManifest(body);
    if (!intake.ok) return refuse(intakeRefusalSentence(intake));
    const manifestHash = computeManifestHash(intake.manifest);
    return {
      capabilityId: capability.id,
      capabilityName: capability.name,
      path,
      manifest: intake.manifest,
      manifestHash,
      security: intake.security,
      unchanged: newest?.manifestHash === manifestHash,
    };
  }
}
