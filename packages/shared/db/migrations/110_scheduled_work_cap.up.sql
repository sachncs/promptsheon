-- 110_scheduled_work_cap.up.sql
-- Scheduled work (evaluation and red-team schedules, the retention sweep) is
-- recorded as platform decisions. Whether it counts toward an organization's
-- daily caps on autonomous actions and spend is the organization's choice:
--   decision_records.scheduled                 1 when the platform acted on a
--                                              standing instruction (a schedule)
--   autonomy_settings.count_scheduled_work     1 (the default) when such
--                                              decisions count toward the caps
-- Rollbacks and rotations are not scheduled work and always count.

ALTER TABLE decision_records ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 0 CHECK (scheduled IN (0, 1));

ALTER TABLE autonomy_settings ADD COLUMN count_scheduled_work INTEGER NOT NULL DEFAULT 1 CHECK (count_scheduled_work IN (0, 1));
