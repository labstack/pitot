-- name: GetAlert :one
SELECT * FROM alerts WHERE rule_id = ? AND namespace = ? AND service = ?
ORDER BY state IN ('pending', 'firing') DESC, created_at DESC
LIMIT 1;

-- name: GetAlertByID :one
SELECT * FROM alerts WHERE id = ?;

-- name: ListAlerts :many
SELECT * FROM alerts
WHERE (CAST(@state_filter AS TEXT) = '' OR state = @state_filter)
  AND (CAST(@namespace_filter AS TEXT) = '' OR namespace = @namespace_filter)
  AND (CAST(@service_filter AS TEXT) = '' OR service = @service_filter)
  AND (CAST(@rule_filter AS TEXT) = '' OR rule_id = @rule_filter)
ORDER BY created_at DESC;

-- name: ListOpenRuleAlerts :many
SELECT * FROM alerts WHERE rule_id = ? AND state IN ('pending', 'firing');

-- name: UpsertAlert :one
INSERT INTO alerts (
    id, rule_id, namespace, service, state, value, fired_at, resolved_at,
    repeated_at, last_evaluated_at, last_delivery_status, last_delivery_at, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    state = excluded.state,
    value = excluded.value,
    fired_at = excluded.fired_at,
    resolved_at = excluded.resolved_at,
    repeated_at = excluded.repeated_at,
    last_evaluated_at = excluded.last_evaluated_at,
    last_delivery_status = excluded.last_delivery_status,
    last_delivery_at = excluded.last_delivery_at,
    created_at = COALESCE(NULLIF(excluded.created_at, ''), alerts.created_at)
RETURNING *;

-- name: DeleteAlert :exec
DELETE FROM alerts WHERE id = ?;

-- name: DeleteAlertsByRuleIDAndState :exec
DELETE FROM alerts WHERE rule_id = ? AND state IN (?, ?);

-- name: UpdateDeliveryStatus :exec
UPDATE alerts SET last_delivery_status = ?, last_delivery_at = ?
WHERE id = ?;

-- name: AlertSummary :many
SELECT state, COUNT(*) AS count FROM alerts GROUP BY state;

-- name: PruneResolved :execresult
DELETE FROM alerts WHERE state = 'resolved' AND datetime(resolved_at) < datetime('now', ? || ' days');
