-- 129_users_email_per_organization.up.sql
-- users.email was UNIQUE across the whole install (migration 001), while a
-- user belongs to the organization that created it (users.org_id, migration
-- 025, which already added the per-organization idx_users_org_email). An
-- address registered by one tenant therefore made POST /api/users in another
-- answer 500 instead of 201 (telling that tenant the address exists
-- elsewhere), and squatted it: the owning organization's identity provider
-- then got SCIM_UNIQUENESS 409 for its own user.
--
-- An address is now unique only within an organization: each organization
-- has its own user for it, and nothing about another tenant's user is
-- reachable through it. idx_users_org_email (org_id, email) stays the
-- constraint.
--
-- SQLite cannot drop a column constraint, so the table is rebuilt with every
-- column, row and index it had except the global UNIQUE. The users triggers
-- of migration 128 go with the old table and are recreated unchanged.

PRAGMA foreign_keys = OFF;

CREATE TABLE users_129 AS SELECT rowid AS old_rowid, * FROM users;

DROP TABLE users;

CREATE TABLE users (
    id         TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    name       TEXT NOT NULL,
    role       TEXT NOT NULL DEFAULT 'reader',
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    org_id     TEXT NOT NULL DEFAULT 'legacy'
);

-- rowid is kept: the first admin is found by (created_at, rowid).
INSERT INTO users (rowid, id, email, name, role, created_at, updated_at, org_id)
SELECT old_rowid, id, email, name, role, created_at, updated_at, org_id
FROM users_129;

DROP TABLE users_129;

CREATE INDEX idx_users_role ON users(role);
CREATE UNIQUE INDEX idx_users_org_email ON users(org_id, email);

CREATE TRIGGER users_admin_insert_onboards_install
AFTER INSERT ON users
WHEN NEW.role = 'admin'
BEGIN
    INSERT OR IGNORE INTO install_onboarding (id, onboarded_at)
    VALUES (0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TRIGGER users_admin_update_onboards_install
AFTER UPDATE OF role ON users
WHEN NEW.role = 'admin'
BEGIN
    INSERT OR IGNORE INTO install_onboarding (id, onboarded_at)
    VALUES (0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

PRAGMA foreign_keys = ON;
