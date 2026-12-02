-- +goose Up
ALTER TABLE alerts ADD COLUMN namespace TEXT NOT NULL DEFAULT '';

-- Match strings.TrimSpace used for rule writes, including Unicode White_Space.
UPDATE alert_rules SET namespace = trim(coalesce(namespace, ''), char(
    9, 10, 11, 12, 13, 32, 133, 160, 5760, 8192, 8193, 8194, 8195,
    8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288
));
UPDATE alert_rules SET namespace = '' WHERE namespace = '*';

UPDATE alerts SET namespace = coalesce((SELECT namespace FROM alert_rules WHERE id = alerts.rule_id), '');

-- Unscoped legacy episodes combined multiple namespaces. End them before
-- evaluation starts tracking concrete targets with independent holds.
DELETE FROM alerts WHERE namespace = '' AND state = 'pending';
UPDATE alerts SET state = 'resolved', resolved_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
WHERE namespace = '' AND state = 'firing';

DROP INDEX alerts_open;
DROP INDEX alerts_rule_service;
CREATE UNIQUE INDEX alerts_open ON alerts (rule_id, namespace, service) WHERE state IN ('pending', 'firing');
CREATE INDEX alerts_rule_service ON alerts (rule_id, namespace, service, created_at);
