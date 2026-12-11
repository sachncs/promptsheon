-- 096_grant_expiry.up.sql
-- A granted access request lasted forever, so access given for a trial
-- could never lapse on its own. expires_at is when a granted request stops
-- counting; only a granted request carries one, and every grant made from
-- now on does.

ALTER TABLE intent_grant_requests ADD COLUMN expires_at TEXT
  CHECK (expires_at IS NULL OR (status = 'granted' AND expires_at > decided_at));
