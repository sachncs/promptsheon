-- 136_merge_request_base_tree.up.sql
-- The tree a merge request merged onto: its target branch's committed tree
-- just before the merge moved it. A merge fast-forwards the target onto the
-- reviewed commit, so once merged the target's head is that commit and the
-- change it brought can no longer be read by diffing against the target.
--
-- Written in the same transaction as the merge. Null for a request that is not
-- merged, and for one merged before this migration, whose base was never
-- recorded (its diff answers 409 MERGE_BASE_UNAVAILABLE).

ALTER TABLE merge_requests ADD COLUMN merge_base_tree_oid TEXT;
