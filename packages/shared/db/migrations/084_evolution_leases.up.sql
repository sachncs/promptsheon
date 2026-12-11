-- One goal evolution per manifest across every server process. A lease is
-- renewed while its run lives and expires if the process dies.
CREATE TABLE evolution_leases (
  lease_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
