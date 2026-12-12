-- 111_canary_rotation_level.up.sql
-- Whether a scheduled canary rotation (a traffic raise or the promotion at full traffic) also needs
-- the organization's autonomy level to be auto-promote. Off by default: the schedule a person set
-- up is the instruction, as before.
ALTER TABLE autonomy_settings ADD COLUMN canary_rotation_needs_auto_promote INTEGER NOT NULL DEFAULT 0
  CHECK (canary_rotation_needs_auto_promote IN (0, 1));
