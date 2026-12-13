-- 126_audit_entry_organization.up.sql
-- An organization's audit log and signed audit report chose entries by the
-- actor's home organization (users.org_id), not the organization the action
-- happened in. A member of several organizations had their actions in B
-- filed under their home A, shown to A and missing from B. Each entry now
-- records the organization it happened in:
--
-- audit_entries
--   organization_id  the organization the action was taken in; stamped when
--                    the entry is appended (falling back to the actor's home
--                    organization when the caller names none).
--
-- The column is not part of an entry's hash: the hash input is the chain's
-- tamper-evidence contract (migration 002), and changing it would break
-- verification of every existing chain and replica. The column is kept from
-- later edits by the append-only trigger, which is lifted only for this
-- one-time backfill and restored unchanged.
--
-- Existing entries are backfilled with the best value available: the
-- organization an entry's details name, when that organization exists
-- (system work, vault and bootstrap entries record it there), else the
-- actor's home organization, which is what they were filed under before.
--
-- audit_archive mirrors audit_entries, so it gains the column too.

ALTER TABLE audit_entries ADD COLUMN organization_id TEXT;
ALTER TABLE audit_archive ADD COLUMN organization_id TEXT;

DROP TRIGGER audit_entries_no_update;

UPDATE audit_entries
SET organization_id = COALESCE(
    (SELECT o.id FROM orgs o
     WHERE o.id = CASE WHEN json_valid(audit_entries.details)
                       THEN CASE WHEN json_type(audit_entries.details, '$.organizationId') = 'text'
                                 THEN json_extract(audit_entries.details, '$.organizationId')
                            END
                  END),
    (SELECT u.org_id FROM users u WHERE u.id = audit_entries.user_id)
);

CREATE TRIGGER audit_entries_no_update
BEFORE UPDATE ON audit_entries
BEGIN
    SELECT RAISE(ABORT, 'audit_entries are append-only');
END;

CREATE INDEX idx_audit_entries_organization ON audit_entries(organization_id);
