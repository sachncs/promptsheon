-- 079_manifest_organization.up.sql
-- Manifests were identified by content hash alone, across every
-- organization. Registering content that another capability already had
-- reassigned the stored row to the new capability, taking the original
-- organization's maker-checker votes with it; drafts saved without a
-- capability were readable and runnable by every organization; and
-- goal-evolution state for identical content was shared between tenants.
--
-- A manifest is now identified by (organization_id, manifest_hash): each
-- organization holds its own copy of the content it stores, with its own
-- approvals and evolution state. Identical content in two organizations is
-- two rows that never interact.
--
-- Backfill: a row takes the organization of its capability when that
-- organization exists. A row without one (a draft, or a capability whose
-- workspace names a missing organization) is assigned to the installation's single
-- organization, ignoring the built-in 'legacy' placeholder from 025 unless
-- it is the only one; otherwise it stays NULL, which no organization can
-- see (fail closed) until an operator assigns it.
--
-- manifest_nodes and manifest_edges were a copy of the nodes and edges
-- already held in manifest_json, written only on some insert paths, so a
-- manifest registered from raw JSON read back with no nodes. manifest_json
-- is now the only source and the copies are dropped.

PRAGMA foreign_keys = OFF;

CREATE TEMP TABLE sole_organization AS
  SELECT id FROM orgs
   WHERE (SELECT COUNT(*) FROM orgs WHERE id <> 'legacy') = 1 AND id <> 'legacy'
      OR (SELECT COUNT(*) FROM orgs WHERE id <> 'legacy') = 0 AND id = 'legacy';

CREATE TABLE manifest_dag_079 AS
  SELECT md.*,
         COALESCE(
           (SELECT o.id FROM capabilities c
              JOIN projects p ON p.id = c.project_id
              JOIN workspaces w ON w.id = p.workspace_id
              JOIN orgs o ON o.id = w.org_id
             WHERE c.id = md.capability_id),
           (SELECT id FROM sole_organization)
         ) AS organization_id,
         EXISTS (SELECT 1 FROM capabilities c WHERE c.id = md.capability_id) AS has_capability
    FROM manifest_dag md;

DROP TABLE manifest_edges;
DROP TABLE manifest_nodes;
DROP TABLE manifest_dag;

CREATE TABLE manifest_dag (
    id TEXT PRIMARY KEY,
    organization_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,
    capability_id TEXT,
    version INTEGER NOT NULL,
    manifest_hash TEXT NOT NULL,
    parent_manifest_hash TEXT,
    goal TEXT NOT NULL DEFAULT '',
    goal_metrics TEXT NOT NULL DEFAULT '{}',
    manifest_json TEXT NOT NULL,
    approved_by TEXT NOT NULL DEFAULT '',
    approved_at TEXT,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (organization_id, manifest_hash)
);

-- Draft placeholders ('', 'unknown') are not capabilities; store them as NULL.
INSERT INTO manifest_dag (id, organization_id, capability_id, version, manifest_hash, parent_manifest_hash, goal, goal_metrics, manifest_json, approved_by, approved_at, created_by, created_at)
  SELECT id, organization_id, CASE WHEN has_capability THEN capability_id END, version, manifest_hash, parent_manifest_hash, goal, goal_metrics, manifest_json, approved_by, approved_at, created_by, created_at
    FROM manifest_dag_079;

CREATE INDEX idx_manifest_dag_capability ON manifest_dag(capability_id);
CREATE INDEX idx_manifest_dag_parent ON manifest_dag(parent_manifest_hash);

CREATE TABLE goal_evolution_state_079 AS
  SELECT g.*,
         (SELECT md.organization_id FROM manifest_dag md WHERE md.manifest_hash = g.manifest_hash) AS organization_id
    FROM goal_evolution_state g;

DROP TABLE goal_evolution_state;

CREATE TABLE goal_evolution_state (
    organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    manifest_hash TEXT NOT NULL,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, manifest_hash)
);

-- State whose manifest has no owning organization cannot be attributed and is not kept.
INSERT INTO goal_evolution_state (organization_id, manifest_hash, state_json, updated_at)
  SELECT organization_id, manifest_hash, state_json, updated_at
    FROM goal_evolution_state_079
   WHERE organization_id IS NOT NULL;

CREATE INDEX idx_goal_evolution_state_organization_updated
  ON goal_evolution_state (organization_id, updated_at DESC);

DROP TABLE goal_evolution_state_079;
DROP TABLE manifest_dag_079;
DROP TABLE sole_organization;

PRAGMA foreign_keys = ON;
