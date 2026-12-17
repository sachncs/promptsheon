-- 138_capability_repo_bindings.up.sql
-- One version system for prompts: a capability may be bound to one file of a
-- repository branch. Merging a change to that file into the branch (or a
-- direct commit to it, where the branch allows one) creates the capability's
-- next version from the merged content, through the same validation and
-- security scan as POST /api/manifests. A change that fails either is refused
-- before the branch moves, so the branch never holds a bound file the
-- capability could not run.
--
-- capability_repo_bindings: at most one binding per capability (primary key)
-- and at most one capability per (repository, branch, path), so a file drives
-- exactly one capability. Capability and repository belong to the same
-- organization; the server checks that when binding. Both cascade: deleting
-- either removes the binding. last_synced_* name the newest commit whose
-- bound file the capability took, and the version holding that content: the
-- one the commit made, or the newest version when the content matched it
-- (NULL once that version is deleted).
--
-- capability_versions.source_*: the repository commit and path a version was
-- made from; NULL for versions made any other way. Migration 031's
-- repo_id/commit_oid columns are not reused: they were backfilled with
-- synthetic values (a project id and a manifest-hash prefix) that name no
-- real commit, and repo_id's foreign key has no ON DELETE action.

CREATE TABLE capability_repo_bindings (
    capability_id          TEXT PRIMARY KEY REFERENCES capabilities(id) ON DELETE CASCADE,
    repository_id          TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    branch                 TEXT NOT NULL CHECK (length(branch) BETWEEN 1 AND 120),
    path                   TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 500),
    created_by             TEXT NOT NULL,
    created_at             TEXT NOT NULL,
    last_synced_commit_oid TEXT,
    last_synced_version_id TEXT REFERENCES capability_versions(id) ON DELETE SET NULL,
    last_synced_at         TEXT,
    UNIQUE (repository_id, branch, path)
);

ALTER TABLE capability_versions ADD COLUMN source_repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL;
ALTER TABLE capability_versions ADD COLUMN source_commit_oid TEXT;
ALTER TABLE capability_versions ADD COLUMN source_path TEXT;
