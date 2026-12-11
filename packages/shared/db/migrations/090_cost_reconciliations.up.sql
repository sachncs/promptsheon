-- 090_cost_reconciliations.up.sql
-- The server books the cost of every model call it makes in cost_ledger,
-- priced from its own table. Nothing checked those figures against what the
-- provider actually billed, so a wrong price, an unbooked call path or use of
-- the key elsewhere went unnoticed.
--
-- cost_reconciliations keeps one row per reconciled UTC day: the provider's
-- billed cost for the day, the ledger's total for the same window, and whether
-- they agree within tolerance. A day is reconciled once, after the provider's
-- figures for it have settled.

CREATE TABLE cost_reconciliations (
  day TEXT PRIMARY KEY CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  provider TEXT NOT NULL,
  provider_usd REAL NOT NULL CHECK (provider_usd >= 0),
  ledger_usd REAL NOT NULL CHECK (ledger_usd >= 0),
  status TEXT NOT NULL CHECK (status IN ('matched', 'mismatch')),
  provider_refreshed_at TEXT,
  checked_at TEXT NOT NULL
);
