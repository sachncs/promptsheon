-- 136_capability_version_settings.up.sql
-- The settings a capability version was built with.
--
-- An intent can declare settings its agent needs on every run (the Review
-- tagger's go-live cutoff). They are asked for once, when the intent's plan
-- is built into a capability version, and fixed for that version: changing
-- one means building a new version. Each row is one declared setting of one
-- version, with its value when it was given.
--
-- capability_version_id: the version built with the setting; its settings
--   go with it.
-- organization_id: the organization the version belongs to, so every read
--   is scoped without walking capability, project and workspace.
-- key: the setting's key within the version (lower-case letters, digits
--   and hyphens), as the plan declared it.
-- position: the order the plan declared the settings in, from 0.
-- name, description: how the setting is named and why the agent needs it.
-- secret: 1 when the value is kept in the vault, under
--   capability-setting/<capability_version_id>/<key>; such a row never holds
--   the value.
-- value: the value of a setting that is not secret; NULL when none was
--   given, and always NULL for a secret one.

CREATE TABLE capability_version_settings (
    capability_version_id TEXT NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
    organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
    position INTEGER NOT NULL CHECK (position >= 0),
    name TEXT NOT NULL CHECK (length(name) >= 1),
    description TEXT NOT NULL DEFAULT '',
    secret INTEGER NOT NULL CHECK (secret IN (0, 1)),
    value TEXT CHECK (value IS NULL OR length(value) >= 1),
    PRIMARY KEY (capability_version_id, key),
    UNIQUE (capability_version_id, position),
    CHECK (secret = 0 OR value IS NULL)
);

CREATE INDEX idx_capability_version_settings_org ON capability_version_settings(organization_id, capability_version_id);
