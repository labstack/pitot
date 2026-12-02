package alert

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/labstack/pitot/internal/db/generated"
	appid "github.com/labstack/pitot/internal/id"
)

// ErrNotFound is returned when a requested record does not exist.
var ErrNotFound = errors.New("not found")

// Store provides CRUD operations for alert rules and alert instances.
type Store struct {
	db *sql.DB
	q  *generated.Queries
}

// NewStore creates a Store backed by the given database connection.
func NewStore(db *sql.DB) *Store {
	return &Store{db: db, q: generated.New(db)}
}

// newID returns a new UUIDv7 string.
func newID() (string, error) {
	id, err := appid.New()
	if err != nil {
		return "", fmt.Errorf("store: generate uuidv7: %w", err)
	}
	return id, nil
}

// ruleToRow converts a domain Rule to generated CreateRuleParams.
func ruleToCreateParams(r Rule) generated.CreateRuleParams {
	return generated.CreateRuleParams{
		ID:              r.ID,
		Name:            r.Name,
		Description:     nullString(r.Description),
		Enabled:         boolToInt64(r.Enabled),
		Service:         nullString(r.Service),
		Namespace:       sql.NullString{String: ruleNamespace(r.Namespace), Valid: true},
		Expression:      r.Expression,
		ForSeconds:      int64(r.ForSeconds),
		CooldownS:       int64(r.CooldownS),
		RepeatIntervalS: int64(r.RepeatIntervalS),
		WebhookURL:      nullString(r.WebhookURL),
		WebhookHeaders:  nullString(r.WebhookHeaders),
		WebhookTemplate: nullString(r.WebhookTemplate),
		NotifyOnResolve: boolToInt64(r.NotifyOnResolve),
		EmailRecipients: encodeRecipients(r.EmailRecipients),
	}
}

// ruleToReplaceParams converts a domain Rule to generated ReplaceRuleParams.
func ruleToReplaceParams(r Rule) generated.ReplaceRuleParams {
	return generated.ReplaceRuleParams{
		ID:              r.ID,
		Name:            r.Name,
		Description:     nullString(r.Description),
		Enabled:         boolToInt64(r.Enabled),
		Service:         nullString(r.Service),
		Namespace:       sql.NullString{String: ruleNamespace(r.Namespace), Valid: true},
		Expression:      r.Expression,
		ForSeconds:      int64(r.ForSeconds),
		CooldownS:       int64(r.CooldownS),
		RepeatIntervalS: int64(r.RepeatIntervalS),
		WebhookURL:      nullString(r.WebhookURL),
		WebhookHeaders:  nullString(r.WebhookHeaders),
		WebhookTemplate: nullString(r.WebhookTemplate),
		NotifyOnResolve: boolToInt64(r.NotifyOnResolve),
		EmailRecipients: encodeRecipients(r.EmailRecipients),
	}
}

// alertRuleToRule converts a generated.AlertRule to a domain Rule.
func alertRuleToRule(ar generated.AlertRule) Rule {
	return Rule{
		ID:                ar.ID,
		Name:              ar.Name,
		Description:       ar.Description.String,
		Enabled:           ar.Enabled != 0,
		Service:           ar.Service.String,
		Namespace:         ruleNamespace(ar.Namespace.String),
		Expression:        ar.Expression,
		ForSeconds:        int(ar.ForSeconds),
		CooldownS:         int(ar.CooldownS),
		RepeatIntervalS:   int(ar.RepeatIntervalS),
		WebhookURL:        ar.WebhookURL.String,
		WebhookHeaders:    ar.WebhookHeaders.String,
		WebhookTemplate:   ar.WebhookTemplate.String,
		NotifyOnResolve:   ar.NotifyOnResolve != 0,
		EmailRecipients:   decodeRecipients(ar.ID, ar.EmailRecipients),
		EmailStatus:       ar.EmailStatus,
		EmailStatusDetail: ar.EmailStatusDetail,
		EmailStatusAt:     ar.EmailStatusAt,
		CreatedAt:         ar.CreatedAt,
		UpdatedAt:         ar.UpdatedAt,
	}
}

// genAlertToAlert converts a generated.Alert to a domain Alert.
func genAlertToAlert(ga generated.Alert) Alert {
	return Alert{
		ID:                 ga.ID,
		RuleID:             ga.RuleID,
		Namespace:          ga.Namespace,
		Service:            ga.Service,
		State:              ga.State,
		Value:              ga.Value.Float64,
		FiredAt:            ga.FiredAt.String,
		ResolvedAt:         ga.ResolvedAt.String,
		RepeatedAt:         ga.RepeatedAt.String,
		LastEvaluatedAt:    ga.LastEvaluatedAt.String,
		LastDeliveryStatus: ga.LastDeliveryStatus.String,
		LastDeliveryAt:     ga.LastDeliveryAt.String,
		CreatedAt:          ga.CreatedAt,
	}
}

// alertToUpsertParams converts a domain Alert to generated UpsertAlertParams.
func alertToUpsertParams(a Alert) generated.UpsertAlertParams {
	return generated.UpsertAlertParams{
		ID:        a.ID,
		RuleID:    a.RuleID,
		Namespace: a.Namespace,
		Service:   a.Service,
		State:     a.State,
		Value: sql.NullFloat64{
			Float64: a.Value,
			Valid:   true,
		},
		FiredAt:            nullString(a.FiredAt),
		ResolvedAt:         nullString(a.ResolvedAt),
		RepeatedAt:         nullString(a.RepeatedAt),
		LastEvaluatedAt:    nullString(a.LastEvaluatedAt),
		LastDeliveryStatus: nullString(a.LastDeliveryStatus),
		LastDeliveryAt:     nullString(a.LastDeliveryAt),
		CreatedAt:          a.CreatedAt,
	}
}

// CreateRule inserts a new alert rule and returns the persisted record.
func (s *Store) CreateRule(r Rule) (Rule, error) {
	id, err := newID()
	if err != nil {
		return Rule{}, err
	}
	r.ID = id
	ar, err := s.q.CreateRule(context.Background(), ruleToCreateParams(r))
	if err != nil {
		return Rule{}, fmt.Errorf("store: create rule: %w", err)
	}
	return alertRuleToRule(ar), nil
}

// GetRule retrieves a rule by ID.
func (s *Store) GetRule(id string) (Rule, error) {
	ar, err := s.q.GetRule(context.Background(), id)
	if errors.Is(err, sql.ErrNoRows) {
		return Rule{}, fmt.Errorf("store: rule %q %w", id, ErrNotFound)
	}
	if err != nil {
		return Rule{}, fmt.Errorf("store: get rule: %w", err)
	}
	return alertRuleToRule(ar), nil
}

// ListRules returns all rules ordered by creation time descending.
func (s *Store) ListRules() ([]Rule, error) {
	rows, err := s.q.ListRules(context.Background())
	if err != nil {
		return nil, fmt.Errorf("store: list rules: %w", err)
	}
	rules := make([]Rule, len(rows))
	for i, ar := range rows {
		rules[i] = alertRuleToRule(ar)
	}
	return rules, nil
}

// ListEnabledRules returns only enabled rules.
func (s *Store) ListEnabledRules() ([]Rule, error) {
	rows, err := s.q.ListEnabledRules(context.Background())
	if err != nil {
		return nil, fmt.Errorf("store: list enabled rules: %w", err)
	}
	rules := make([]Rule, len(rows))
	for i, ar := range rows {
		rules[i] = alertRuleToRule(ar)
	}
	return rules, nil
}

// ReplaceRule replaces a rule by ID and returns the persisted record.
func (s *Store) ReplaceRule(r Rule) (Rule, error) {
	updated, _, err := s.replaceRule(r, nil, time.Now())
	return updated, err
}

func (s *Store) replaceRule(r Rule, recipients []string, now time.Time) (Rule, []Alert, error) {
	ctx := context.Background()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Rule{}, nil, err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.q.WithTx(tx)
	ar, err := q.ReplaceRule(ctx, ruleToReplaceParams(r))
	if errors.Is(err, sql.ErrNoRows) {
		return Rule{}, nil, ErrNotFound
	}
	if err != nil {
		return Rule{}, nil, err
	}
	rule := alertRuleToRule(ar)
	open, err := q.ListOpenRuleAlerts(ctx, rule.ID)
	if err != nil {
		return Rule{}, nil, err
	}
	var notify []Alert
	for _, row := range open {
		if rule.Enabled && rule.matches(serviceTarget{row.Namespace, row.Service}) {
			continue
		}
		if row.State == "pending" {
			if err := q.DeleteAlert(ctx, row.ID); err != nil {
				return Rule{}, nil, err
			}
			continue
		}
		a := genAlertToAlert(row)
		a.State = "resolved"
		a.ResolvedAt = now.Format(time.RFC3339)
		a.LastEvaluatedAt = a.ResolvedAt
		saved, err := upsertAlert(q, a)
		if err != nil {
			return Rule{}, nil, err
		}
		if rule.NotifyOnResolve {
			notify = append(notify, saved)
			if len(recipients) > 0 {
				if err := queueAlertEmail(ctx, q, saved, recipients, newEmailContent(rule, saved, "resolved", now), now); err != nil {
					return Rule{}, nil, err
				}
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return Rule{}, nil, err
	}
	return rule, notify, nil
}

// DeleteRule deletes a rule by ID (cascades to alerts).
func (s *Store) DeleteRule(id string) error {
	rows, err := s.q.DeleteRule(context.Background(), id)
	if err != nil {
		return fmt.Errorf("store: delete rule: %w", err)
	}
	if rows == 0 {
		return fmt.Errorf("store: rule %q: %w", id, ErrNotFound)
	}
	return nil
}

// UpsertAlert inserts an alert episode, or updates the one with a.ID. Each
// episode is its own row; at most one per (rule_id, namespace, service) is open.
func (s *Store) UpsertAlert(a Alert) (Alert, error) {
	return upsertAlert(s.q, a)
}

func upsertAlert(q *generated.Queries, a Alert) (Alert, error) {
	// Only the engine starts an episode. An update without a start keeps the
	// stored one; a new alert must bring its own.
	if a.CreatedAt == "" {
		if a.ID == "" {
			return Alert{}, fmt.Errorf("store: new alert (%q, %q) needs created_at", a.RuleID, a.Service)
		}
		if _, err := q.GetAlertByID(context.Background(), a.ID); errors.Is(err, sql.ErrNoRows) {
			return Alert{}, fmt.Errorf("store: new alert (%q, %q) needs created_at", a.RuleID, a.Service)
		} else if err != nil {
			return Alert{}, fmt.Errorf("store: get alert: %w", err)
		}
	} else {
		started, err := parseStoredTime(a.CreatedAt)
		if err != nil {
			return Alert{}, fmt.Errorf("store: alert created_at: %w", err)
		}
		a.CreatedAt = formatStoredTime(started)
	}
	if a.ID == "" {
		id, err := newID()
		if err != nil {
			return Alert{}, err
		}
		a.ID = id
	}
	ga, err := q.UpsertAlert(context.Background(), alertToUpsertParams(a))
	if err != nil {
		return Alert{}, fmt.Errorf("store: upsert alert: %w", err)
	}
	return genAlertToAlert(ga), nil
}

// GetAlert retrieves the latest episode of (rule_id, namespace, service): the open one
// when there is one, else the most recent resolved one.
func (s *Store) GetAlert(ruleID, namespace, service string) (Alert, error) {
	ga, err := s.q.GetAlert(context.Background(), generated.GetAlertParams{
		RuleID:    ruleID,
		Namespace: namespace,
		Service:   service,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return Alert{}, fmt.Errorf("store: alert (%q, %q): %w", ruleID, service, ErrNotFound)
	}
	if err != nil {
		return Alert{}, fmt.Errorf("store: get alert: %w", err)
	}
	return genAlertToAlert(ga), nil
}

// ListAlerts returns episodes matching all supplied filters.
func (s *Store) ListAlerts(state, namespace, service, ruleID string) ([]Alert, error) {
	rows, err := s.q.ListAlerts(context.Background(), generated.ListAlertsParams{
		StateFilter: state, NamespaceFilter: ruleNamespace(namespace), ServiceFilter: service, RuleFilter: ruleID,
	})
	return genAlertsToAlerts(rows), err
}

func ruleNamespace(value string) string {
	value = strings.TrimSpace(value)
	if value == "*" {
		return ""
	}
	return value
}

// genAlertsToAlerts converts a slice of generated.Alert to domain []Alert.
func genAlertsToAlerts(rows []generated.Alert) []Alert {
	alerts := make([]Alert, len(rows))
	for i, ga := range rows {
		alerts[i] = genAlertToAlert(ga)
	}
	return alerts
}

// DeleteAlert deletes an alert by ID.
func (s *Store) DeleteAlert(id string) error {
	if err := s.q.DeleteAlert(context.Background(), id); err != nil {
		return fmt.Errorf("store: delete alert: %w", err)
	}
	return nil
}

// UpdateDeliveryStatus updates only the delivery status columns of one alert episode.
// This is used by fireWebhookAsync to avoid overwriting alert state that may have changed
// between when the goroutine was launched and when the webhook completed.
func (s *Store) UpdateDeliveryStatus(id, status, deliveredAt string) error {
	err := s.q.UpdateDeliveryStatus(context.Background(), generated.UpdateDeliveryStatusParams{
		LastDeliveryStatus: nullString(status),
		LastDeliveryAt:     nullString(deliveredAt),
		ID:                 id,
	})
	if err != nil {
		return fmt.Errorf("store: update delivery status: %w", err)
	}
	return nil
}

// AlertSummary returns counts of alerts grouped by state.
func (s *Store) AlertSummary() (Summary, error) {
	rows, err := s.q.AlertSummary(context.Background())
	if err != nil {
		return Summary{}, fmt.Errorf("store: alert summary: %w", err)
	}
	var sum Summary
	for _, row := range rows {
		switch row.State {
		case "firing":
			sum.Firing = int(row.Count)
		case "pending":
			sum.Pending = int(row.Count)
		case "resolved":
			sum.Resolved = int(row.Count)
		}
	}
	return sum, nil
}

// PruneResolved deletes resolved alerts older than days days.
// Returns the number of rows deleted.
func (s *Store) PruneResolved(days int) (int64, error) {
	res, err := s.q.PruneResolved(context.Background(), nullString(fmt.Sprintf("-%d", days)))
	if err != nil {
		return 0, fmt.Errorf("store: prune resolved: %w", err)
	}
	return res.RowsAffected()
}

// boolToInt64 converts a bool to int64 for SQLite storage.
func boolToInt64(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// nullString wraps an empty string as sql.NullString{Valid: false}.
func nullString(s string) sql.NullString {
	return sql.NullString{String: s, Valid: s != ""}
}
