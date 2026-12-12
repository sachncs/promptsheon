-- A record of every decision that changes what an organization's agents are
-- or may do: who made it (a person or the platform acting on its own), what
-- it decided about which subject, why, on what evidence, and at which
-- autonomy level. The audit chain proves the record was not altered; this
-- table lets the organization read its own decisions, which the chain
-- cannot show for decisions the platform made.
CREATE TABLE IF NOT EXISTS decision_records (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person', 'platform')),
  -- The person's user id, or the platform component that decided (e.g. "self-evolve").
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  -- JSON object of the evidence the decision rested on.
  evidence TEXT NOT NULL DEFAULT '{}',
  -- The organization's autonomy level when the platform decided; null for a person's decision.
  autonomy_level TEXT CHECK (autonomy_level IS NULL OR autonomy_level IN ('observe', 'propose', 'auto-canary', 'auto-promote')),
  -- What the decision spent, in USD; counted against the organization's autonomy budget.
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_records_org_created
  ON decision_records (organization_id, created_at);
CREATE INDEX IF NOT EXISTS idx_decision_records_subject
  ON decision_records (organization_id, subject_kind, subject_id);

-- How far an organization lets the platform act on its own, and the brakes on it.
CREATE TABLE IF NOT EXISTS autonomy_settings (
  organization_id TEXT PRIMARY KEY,
  -- observe: watch and report only; propose: also evolve and file proposals;
  -- auto-canary: also start approved candidates as canaries; auto-promote: also promote passing canaries.
  level TEXT NOT NULL DEFAULT 'observe' CHECK (level IN ('observe', 'propose', 'auto-canary', 'auto-promote')),
  max_actions_per_day INTEGER NOT NULL DEFAULT 20 CHECK (max_actions_per_day >= 0),
  max_spend_usd_per_day REAL NOT NULL DEFAULT 5 CHECK (max_spend_usd_per_day >= 0),
  -- The kill switch: while set, the platform takes no action on its own.
  halted INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
  halt_reason TEXT,
  -- Failed autonomous actions in a row, and when the platform may try again.
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_until TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);
