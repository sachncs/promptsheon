-- A red-team pack run records the responses an organization's agent gave
-- to attack prompts, so it belongs to that organization. Runs recorded
-- before this had no owner; they stay unowned and are never served.
ALTER TABLE redteam_runs ADD COLUMN organization_id TEXT;
CREATE INDEX IF NOT EXISTS idx_redteam_runs_org ON redteam_runs(organization_id, pack_id);
