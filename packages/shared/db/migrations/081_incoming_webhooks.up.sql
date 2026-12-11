-- 081_incoming_webhooks.up.sql
-- Incoming webhooks: an organization's signed HTTP endpoints that start a
-- durable execution of one of its agents.
--
-- The signing secret is not stored here; it lives in the organization's
-- vault under 'incoming-webhook/<id>'.
--
-- A delivery is recorded only after its signature verifies. The digest of
-- that signature is unique per webhook, so a captured request cannot be
-- delivered twice, across restarts and server instances.
--
-- webhook_endpoints, the global table nothing read or wrote, is dropped.

CREATE TABLE incoming_webhooks (
    id                 TEXT PRIMARY KEY,
    organization_id    TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    label              TEXT NOT NULL,
    agent_hash         TEXT NOT NULL CHECK (length(agent_hash) = 64),
    events_json        TEXT NOT NULL,
    input_mapping_json TEXT NOT NULL,
    active             INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    created_by         TEXT NOT NULL
);

CREATE INDEX idx_incoming_webhooks_org
    ON incoming_webhooks (organization_id, created_at DESC);

CREATE TABLE incoming_webhook_deliveries (
    id                TEXT PRIMARY KEY,
    webhook_id        TEXT NOT NULL REFERENCES incoming_webhooks(id) ON DELETE CASCADE,
    organization_id   TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    signature_digest  TEXT NOT NULL,
    event_type        TEXT NOT NULL,
    event_id          TEXT,
    execution_job_id  TEXT,
    received_at       TEXT NOT NULL,
    UNIQUE (webhook_id, signature_digest)
);

CREATE INDEX idx_incoming_webhook_deliveries_webhook
    ON incoming_webhook_deliveries (webhook_id, received_at DESC);
CREATE INDEX idx_incoming_webhook_deliveries_received
    ON incoming_webhook_deliveries (received_at);

DROP TABLE webhook_endpoints;
