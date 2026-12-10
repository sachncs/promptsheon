-- 078_alert_organization.up.sql
-- Alert rules and alerts were global: every organization listed, edited and
-- acknowledged every other organization's rows. Both tables now carry the
-- owning organization and every read and write is scoped by it.
--
-- Backfill: existing rows have no recorded owner. When the install has a
-- single organization (ignoring the built-in 'legacy' placeholder from 025
-- unless it is the only one) they are assigned to it; otherwise they stay
-- NULL, which no organization can see (fail closed) until an operator
-- assigns them. An alert inherits its rule's organization when it has one.

ALTER TABLE alert_rules ADD COLUMN organization_id TEXT REFERENCES orgs(id) ON DELETE CASCADE;
ALTER TABLE alerts ADD COLUMN organization_id TEXT REFERENCES orgs(id) ON DELETE CASCADE;

CREATE TEMP TABLE sole_organization AS
  SELECT id FROM orgs
   WHERE (SELECT COUNT(*) FROM orgs WHERE id <> 'legacy') = 1 AND id <> 'legacy'
      OR (SELECT COUNT(*) FROM orgs WHERE id <> 'legacy') = 0 AND id = 'legacy';

UPDATE alert_rules
   SET organization_id = (SELECT id FROM sole_organization)
 WHERE organization_id IS NULL;

UPDATE alerts
   SET organization_id = COALESCE(
         (SELECT r.organization_id FROM alert_rules r WHERE r.id = alerts.rule_id),
         (SELECT id FROM sole_organization)
       )
 WHERE organization_id IS NULL;

DROP TABLE sole_organization;

CREATE INDEX idx_alert_rules_organization ON alert_rules(organization_id);
CREATE INDEX idx_alerts_organization_status ON alerts(organization_id, status);
