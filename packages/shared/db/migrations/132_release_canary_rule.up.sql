-- 132_release_canary_rule.up.sql
-- Stores the two canary-rule fields PUT /api/releases/:id/canary-rule took
-- but kept only in its audit entry.
--
-- canary_window_seconds: how far back the canary monitor and rotation look
-- for finished evaluation runs of the release. NULL judges on the newest
-- finished run however old, as before this migration.
--
-- canary_segment_expr: the source of the rule's segment expression (the
-- grammar in packages/shared/src/canary-segment.ts), validated when written.
-- While the release is a canary only requests it matches may be served by
-- it. NULL means every request, as before this migration.

ALTER TABLE releases ADD COLUMN canary_window_seconds INTEGER
    CHECK (canary_window_seconds IS NULL OR (canary_window_seconds >= 1 AND canary_window_seconds <= 2592000));

ALTER TABLE releases ADD COLUMN canary_segment_expr TEXT
    CHECK (canary_segment_expr IS NULL OR (length(canary_segment_expr) BETWEEN 1 AND 1000));
