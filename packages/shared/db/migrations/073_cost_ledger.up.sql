-- Rolling spend ledger behind the daily cost caps. Persisted so a restart
-- cannot reset the day's spend and silently re-open an exhausted budget.
CREATE TABLE IF NOT EXISTS cost_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
  recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cost_ledger_org_time
  ON cost_ledger (org_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_cost_ledger_org_capability_time
  ON cost_ledger (org_id, capability_id, recorded_at);
