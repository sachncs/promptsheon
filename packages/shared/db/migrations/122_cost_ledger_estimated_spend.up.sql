-- 122_cost_ledger_estimated_spend.up.sql
-- A model call a cancel or time limit cuts off reports no usage, yet the
-- provider may bill the work it did, so the executor books the call's
-- reservation, its worst-case estimate, in cost_ledger. Booked like any other
-- spend, those amounts made a day's ledger total sit above the provider's bill
-- with nothing to tell an operator why.
--
-- cost_ledger.estimated marks such a row (1); every other row is priced from
-- usage the provider reported or a cost it billed (0). The caps still count
-- estimated rows, so a cut-off call cannot make room for more spend.
--
-- cost_reconciliations.ledger_estimated_usd keeps how much of a reconciled
-- day's ledger total was estimated. The provider's bill matches when it falls
-- between the ledger total less those estimates and the ledger total, within
-- tolerance.

ALTER TABLE cost_ledger ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0 CHECK (estimated IN (0, 1));

ALTER TABLE cost_reconciliations ADD COLUMN ledger_estimated_usd REAL NOT NULL DEFAULT 0 CHECK (ledger_estimated_usd >= 0);
