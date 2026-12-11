-- Prompt-token split of each booked call, so prompt-cache effectiveness can be
-- reported per capability. Null on rows booked without usage (estimated spend).
ALTER TABLE cost_ledger ADD COLUMN prompt_tokens INTEGER CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0);
ALTER TABLE cost_ledger ADD COLUMN cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0);
ALTER TABLE cost_ledger ADD COLUMN cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0);
