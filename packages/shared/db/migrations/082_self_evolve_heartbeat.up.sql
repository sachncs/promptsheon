-- A running self-evolve cycle beats a heartbeat; only a cycle whose
-- heartbeat stopped is reconciled as interrupted, so a replica that starts
-- does not fail cycles another live replica is running.
ALTER TABLE self_evolve_cycles ADD COLUMN heartbeat_at INTEGER;
UPDATE self_evolve_cycles SET heartbeat_at = started_at WHERE heartbeat_at IS NULL;
