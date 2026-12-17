import type Database from 'better-sqlite3';
import { AuditChain } from '../../src/audit/chain.js';
import { CapabilityBindingService } from '../../src/application/capability-binding-service.js';
import type { RepositoryService } from '../../src/application/repository-service.js';
import { BranchRepo } from '../../src/repos/branch.js';
import { CapabilityBindingRepo } from '../../src/repos/capability-binding.js';
import { CapabilityRepo } from '../../src/repos/capability.js';
import { CommitRepo } from '../../src/repos/commit.js';
import { ManifestRepo } from '../../src/repos/manifest.js';
import { PromptScanRepo } from '../../src/repos/prompt-scan.js';
import { RepoStore } from '../../src/repos/repo-store.js';
import { VersionRepo } from '../../src/repos/version.js';

/** The capability binding service over `db`'s real repositories, as the server composes it. */
export function capabilityBindingService(db: Database.Database, repositories: RepositoryService): CapabilityBindingService {
  return new CapabilityBindingService({
    bindings: new CapabilityBindingRepo(db),
    capabilities: new CapabilityRepo(db),
    versions: new VersionRepo(db),
    manifests: new ManifestRepo(db),
    promptScans: new PromptScanRepo(db),
    repositories,
    branches: new BranchRepo(db),
    commits: new CommitRepo(db),
    repoStore: new RepoStore(db),
    audit: new AuditChain(db),
    atomically: (work) => db.transaction(work)(),
  });
}
