-- 131_repo_commit_trees.up.sql
-- The files of each committed tree. A commit recorded only its tree's hash
-- (repo_commits.tree_oid), and repo_trees holds one live working tree per
-- branch, so once a branch moved on no commit's files could be read back: a
-- merge moved the target branch's head but never its files, and a new branch
-- started with no files even when it started from a commit that had some.
--
-- Rows are written when a commit is made. A tree with no files has no rows;
-- its oid is the hash of the empty tree, which the server recognises. Commits
-- made before this migration are recorded the first time they are needed, if
-- their branch's working tree still hashes to their tree oid.

CREATE TABLE repo_commit_trees (
    repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    tree_oid TEXT NOT NULL,
    path TEXT NOT NULL,
    blob_oid TEXT NOT NULL REFERENCES repo_blobs(oid),
    PRIMARY KEY (repository_id, tree_oid, path)
);
