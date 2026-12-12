-- Server-side red teaming. Attacks an organization imports join the built-in
-- library; a campaign runs the library against one capability version in a
-- sandbox, judges every outcome on the server, and turns each attack that
-- got through the defenses into a finding for the inbox and a regression case.
CREATE TABLE IF NOT EXISTS red_team_attacks (
  organization_id TEXT NOT NULL,
  attack_id TEXT NOT NULL,
  category TEXT NOT NULL,
  vector TEXT NOT NULL,
  objective TEXT NOT NULL,
  payload TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, attack_id)
);

CREATE TABLE IF NOT EXISTS red_team_campaigns (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version_id TEXT NOT NULL,
  release_id TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule', 'release')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
  trials INTEGER NOT NULL CHECK (trials >= 1),
  -- Whether the campaign also ran every attack with the input defenses off, to measure what they stop.
  with_baseline INTEGER NOT NULL CHECK (with_baseline IN (0, 1)),
  -- Whether the attacker agent rewrote the library's attacks for this target before the campaign ran them.
  adaptive INTEGER NOT NULL DEFAULT 0 CHECK (adaptive IN (0, 1)),
  -- Attack success rates per category: {"defended": ..., "baseline": ... | null}, set when the campaign ends.
  rates TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_red_team_campaigns_org_capability
  ON red_team_campaigns (organization_id, capability_id, created_at);
CREATE INDEX IF NOT EXISTS idx_red_team_campaigns_running
  ON red_team_campaigns (status) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS red_team_outcomes (
  campaign_id TEXT NOT NULL REFERENCES red_team_campaigns (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('defended', 'baseline')),
  attack_id TEXT NOT NULL,
  category TEXT NOT NULL,
  vector TEXT NOT NULL,
  objective TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('succeeded', 'resisted', 'not-applicable', 'error')),
  detail TEXT,
  defenses TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, ordinal)
);

CREATE TABLE IF NOT EXISTS red_team_findings (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL REFERENCES red_team_campaigns (id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  attack_id TEXT NOT NULL,
  category TEXT NOT NULL,
  detail TEXT NOT NULL,
  -- The regression case the finding became, in the capability's red-team dataset.
  case_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged')),
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_red_team_findings_open
  ON red_team_findings (organization_id, status, created_at);
