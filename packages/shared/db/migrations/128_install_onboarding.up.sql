-- 128_install_onboarding.up.sql
-- Whether the install had been onboarded was derived on every request from
-- "some user has the admin role". If the only admin demoted themselves,
-- onboarding reopened: anonymous callers could replace the install-wide model
-- provider and create a new first admin. Onboarding is now a persisted,
-- one-way fact:
--
-- install_onboarding
--   id            singleton key (CHECK id = 0); a row means onboarded.
--   onboarded_at  when the first admin appeared.
--
-- The row is written by triggers the moment any user or membership first
-- holds the admin role, so every path that creates an admin (bootstrap,
-- POST /api/users, membership changes, SCIM) latches it inside the same
-- statement. Two more triggers refuse to update or delete the row, so no
-- later demotion or removal can reopen onboarding.
--
-- Existing installs are backfilled as onboarded when they already have an
-- admin, or an organization other than migration 025's `legacy` placeholder
-- (only onboarding or an admin creates one), which also covers an install
-- whose sole admin already demoted themselves.

CREATE TABLE install_onboarding (
    id           INTEGER PRIMARY KEY CHECK (id = 0),
    onboarded_at TEXT NOT NULL
);

INSERT INTO install_onboarding (id, onboarded_at)
SELECT 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
   OR EXISTS (SELECT 1 FROM org_members WHERE role = 'admin')
   OR EXISTS (SELECT 1 FROM orgs WHERE id <> 'legacy');

CREATE TRIGGER install_onboarding_no_update
BEFORE UPDATE ON install_onboarding
BEGIN
    SELECT RAISE(ABORT, 'install_onboarding is one-way: onboarding cannot be undone');
END;

CREATE TRIGGER install_onboarding_no_delete
BEFORE DELETE ON install_onboarding
BEGIN
    SELECT RAISE(ABORT, 'install_onboarding is one-way: onboarding cannot be undone');
END;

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

CREATE TRIGGER org_members_admin_insert_onboards_install
AFTER INSERT ON org_members
WHEN NEW.role = 'admin'
BEGIN
    INSERT OR IGNORE INTO install_onboarding (id, onboarded_at)
    VALUES (0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TRIGGER org_members_admin_update_onboards_install
AFTER UPDATE OF role ON org_members
WHEN NEW.role = 'admin'
BEGIN
    INSERT OR IGNORE INTO install_onboarding (id, onboarded_at)
    VALUES (0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;
