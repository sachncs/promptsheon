-- Lets the queue claim read the oldest job of a state straight from an index
-- instead of sorting every available job on each claim.
CREATE INDEX idx_execution_jobs_state_created ON execution_jobs(state, created_at);
