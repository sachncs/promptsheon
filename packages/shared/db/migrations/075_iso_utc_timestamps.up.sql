-- Normalise every stored timestamp to ISO-8601 UTC with milliseconds and a
-- trailing Z (2026-12-09T21:15:04.123Z).
--
-- SQLite's CURRENT_TIMESTAMP and DEFAULT CURRENT_TIMESTAMP columns wrote
-- "YYYY-MM-DD HH:MM:SS" with no zone, while application code bound
-- Date#toISOString(). Browsers read the zone-less form as local time, and
-- because ' ' sorts before 'T' the two forms compare wrongly as text on the
-- same day. Repositories now write the ISO form everywhere; this migration
-- rewrites the rows written before that. Values already in ISO form do not
-- match the GLOB and are left alone. Audit tables are skipped: their
-- timestamps are covered by the hash chain and must not change.
--
-- A fractional part, if present, is padded or truncated to milliseconds.

-- Drop the updated_at trigger while rewriting reviewed_at, so the rewrite does
-- not stamp updated_at with the current time; it is recreated at the end with
-- the ISO expression.
DROP TRIGGER IF EXISTS mutation_proposals_updated_at;

UPDATE _migrations SET
    applied_at = CASE WHEN applied_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(applied_at, ' ', 'T') || CASE WHEN length(applied_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE applied_at END;

UPDATE users SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE api_keys SET
    expires_at = CASE WHEN expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(expires_at, ' ', 'T') || CASE WHEN length(expires_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE expires_at END,
    last_used = CASE WHEN last_used GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(last_used, ' ', 'T') || CASE WHEN length(last_used) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE last_used END,
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE provider_keys SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END,
    rotated_at = CASE WHEN rotated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(rotated_at, ' ', 'T') || CASE WHEN length(rotated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE rotated_at END,
    last_used_at = CASE WHEN last_used_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(last_used_at, ' ', 'T') || CASE WHEN length(last_used_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE last_used_at END;

UPDATE workspaces SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE projects SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE capabilities SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE capability_versions SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE executions SET
    timestamp = CASE WHEN timestamp GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(timestamp, ' ', 'T') || CASE WHEN length(timestamp) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE timestamp END;

UPDATE approvals SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE schedules SET
    next_fire_at = CASE WHEN next_fire_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(next_fire_at, ' ', 'T') || CASE WHEN length(next_fire_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE next_fire_at END,
    last_fire_at = CASE WHEN last_fire_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(last_fire_at, ' ', 'T') || CASE WHEN length(last_fire_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE last_fire_at END,
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE datasets SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE preconditions SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE eval_runs SET
    started_at = CASE WHEN started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(started_at, ' ', 'T') || CASE WHEN length(started_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE started_at END,
    finished_at = CASE WHEN finished_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(finished_at, ' ', 'T') || CASE WHEN length(finished_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE finished_at END;

UPDATE alert_rules SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE alerts SET
    triggered_at = CASE WHEN triggered_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(triggered_at, ' ', 'T') || CASE WHEN length(triggered_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE triggered_at END,
    resolved_at = CASE WHEN resolved_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(resolved_at, ' ', 'T') || CASE WHEN length(resolved_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE resolved_at END,
    acknowledged_at = CASE WHEN acknowledged_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(acknowledged_at, ' ', 'T') || CASE WHEN length(acknowledged_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE acknowledged_at END;

UPDATE notification_groups SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE alert_rule_notification_groups SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE recommendations SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE decisions SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE lineage_edges SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE feature_flags SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE webhook_endpoints SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE vault_state SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE ws_state SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE enforcer_state SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE idempotency_cache SET
    expires_at = CASE WHEN expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(expires_at, ' ', 'T') || CASE WHEN length(expires_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE expires_at END,
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE system_config SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE bandit_arm_counters SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE capability_contracts SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE self_evolve_state SET
    last_attempt_at = CASE WHEN last_attempt_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(last_attempt_at, ' ', 'T') || CASE WHEN length(last_attempt_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE last_attempt_at END,
    last_promote_at = CASE WHEN last_promote_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(last_promote_at, ' ', 'T') || CASE WHEN length(last_promote_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE last_promote_at END,
    cycle_started_at = CASE WHEN cycle_started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(cycle_started_at, ' ', 'T') || CASE WHEN length(cycle_started_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE cycle_started_at END;

UPDATE orgs SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE repositories SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE branches SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE tags SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE repo_trees SET
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE repo_pinned_trees SET
    committed_at = CASE WHEN committed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(committed_at, ' ', 'T') || CASE WHEN length(committed_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE committed_at END;

UPDATE merge_requests SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END,
    merged_at = CASE WHEN merged_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(merged_at, ' ', 'T') || CASE WHEN length(merged_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE merged_at END;

UPDATE merge_request_approvals SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE merge_request_comments SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE signing_keys SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    deactivated_at = CASE WHEN deactivated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(deactivated_at, ' ', 'T') || CASE WHEN length(deactivated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE deactivated_at END;

UPDATE releases SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    activated_at = CASE WHEN activated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(activated_at, ' ', 'T') || CASE WHEN length(activated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE activated_at END,
    superseded_at = CASE WHEN superseded_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(superseded_at, ' ', 'T') || CASE WHEN length(superseded_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE superseded_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE release_transitions SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE eval_suites SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END;

UPDATE eval_suite_versions SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE human_review_queue SET
    submitted_at = CASE WHEN submitted_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(submitted_at, ' ', 'T') || CASE WHEN length(submitted_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE submitted_at END,
    decided_at = CASE WHEN decided_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(decided_at, ' ', 'T') || CASE WHEN length(decided_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE decided_at END;

UPDATE vault_secrets SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    rotated_at = CASE WHEN rotated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(rotated_at, ' ', 'T') || CASE WHEN length(rotated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE rotated_at END;

UPDATE org_exports SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE vault_keyring SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    rotated_at = CASE WHEN rotated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(rotated_at, ' ', 'T') || CASE WHEN length(rotated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE rotated_at END;

UPDATE redteam_packs SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE redteam_cases SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE redteam_runs SET
    run_at = CASE WHEN run_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(run_at, ' ', 'T') || CASE WHEN length(run_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE run_at END;

UPDATE experiment_variants SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE experiment_assignments SET
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE eval_incident_proposals SET
    reviewed_at = CASE WHEN reviewed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(reviewed_at, ' ', 'T') || CASE WHEN length(reviewed_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE reviewed_at END,
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END;

UPDATE eval_suite_runs SET
    started_at = CASE WHEN started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(started_at, ' ', 'T') || CASE WHEN length(started_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE started_at END,
    finished_at = CASE WHEN finished_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(finished_at, ' ', 'T') || CASE WHEN length(finished_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE finished_at END;

UPDATE mutation_proposals SET
    reviewed_at = CASE WHEN reviewed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(reviewed_at, ' ', 'T') || CASE WHEN length(reviewed_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE reviewed_at END,
    created_at = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(created_at, ' ', 'T') || CASE WHEN length(created_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE created_at END,
    updated_at = CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(updated_at, ' ', 'T') || CASE WHEN length(updated_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE updated_at END,
    promoted_at = CASE WHEN promoted_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
      THEN substr(replace(promoted_at, ' ', 'T') || CASE WHEN length(promoted_at) = 19 THEN '.000' ELSE '000' END, 1, 23) || 'Z' ELSE promoted_at END;

CREATE TRIGGER mutation_proposals_updated_at
AFTER UPDATE OF status, candidate_hash, evaluation_run_id, decision_reason, reviewed_by, reviewed_at
ON mutation_proposals
BEGIN
    UPDATE mutation_proposals SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;
