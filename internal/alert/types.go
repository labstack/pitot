package alert

import "time"

// Rule defines an alert condition evaluated against the observability data.
type Rule struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Description     string `json:"description,omitempty"`
	Enabled         bool   `json:"enabled"`
	Service         string `json:"service,omitempty"`
	Namespace       string `json:"namespace,omitempty"`
	Expression      string `json:"expression"`
	ForSeconds      int    `json:"for_seconds"`
	CooldownS       int    `json:"cooldown_s"`
	RepeatIntervalS int    `json:"repeat_interval_s"`
	WebhookURL      string `json:"webhook_url,omitempty"`
	WebhookHeaders  string `json:"webhook_headers,omitempty"`
	WebhookTemplate string `json:"webhook_template,omitempty"`
	NotifyOnResolve bool   `json:"notify_on_resolve"`
	// EmailRecipients are this rule's own addresses. Empty means none: the
	// default destination then applies if the rule has no webhook either.
	EmailRecipients []string `json:"email_recipients,omitempty"`
	// EmailStatus reports the rule's latest email notification: sent, retrying,
	// failed, suppressed, or unavailable. The server owns these three fields.
	EmailStatus       string `json:"email_status,omitempty"`
	EmailStatusDetail string `json:"email_status_detail,omitempty"`
	EmailStatusAt     string `json:"email_status_at,omitempty"`
	CreatedAt         string `json:"created_at"`
	UpdatedAt         string `json:"updated_at"`
}

// Alert represents the current state of an alert instance for one rule, namespace and service.
type Alert struct {
	ID                 string  `json:"id"`
	RuleID             string  `json:"rule_id"`
	Namespace          string  `json:"namespace"`
	Service            string  `json:"service"`
	State              string  `json:"state"`
	Value              float64 `json:"value"` // The first variable the rule reads, at the last evaluation
	FiredAt            string  `json:"fired_at,omitempty"`
	ResolvedAt         string  `json:"resolved_at,omitempty"`
	RepeatedAt         string  `json:"repeated_at,omitempty"`
	LastEvaluatedAt    string  `json:"last_evaluated_at,omitempty"`
	LastDeliveryStatus string  `json:"last_delivery_status,omitempty"`
	LastDeliveryAt     string  `json:"last_delivery_at,omitempty"`
	CreatedAt          string  `json:"created_at"`
}

// Env holds the metric values available to alert expressions.
//
// The `expr` tag is the name a rule author writes, and each field's doc comment
// is published as that variable's description by cmd/pitot-docgen. Adding a
// field here adds a row to the reference; describe it in a sentence a rule
// author would find useful, not in terms of how it is computed.
type Env struct {
	// Fraction of served spans with error status in the current window, from 0 to 1. Null without served spans.
	ErrorRate *float64 `expr:"error_rate" json:"error_rate"`
	// Fraction of CLIENT and PRODUCER spans with error status in the current window, from 0 to 1. Null without outbound spans.
	CallErrorRate *float64 `expr:"call_error_rate" json:"call_error_rate"`
	// Approximate whole-window median latency in milliseconds for served spans.
	P50 *float64 `expr:"p50" json:"p50"`
	// Approximate whole-window 95th percentile latency in milliseconds for served spans.
	P95 *float64 `expr:"p95" json:"p95"`
	// Total span count over the current rollup window, not requests per second.
	// Pair it with an error threshold to avoid firing on very little traffic.
	Throughput float64 `expr:"throughput" json:"throughput"`
	// Log records recorded for the service over the window.
	LogCount float64 `expr:"log_count" json:"log_count"`
	// The signed anomaly score with the largest magnitude for this namespace
	// and service, in standard deviations from its recent baseline. Zero when
	// the detector reports no anomaly for the pair.
	ZScore float64 `expr:"z_score" json:"z_score"`
	// The detector's instance-wide composite 0-100 health score. Every service
	// receives the same score; it is not a per-service value.
	HealthScore float64 `expr:"health_score" json:"health_score"`
	// Relative change in request error rate against the preceding rollup window, as a
	// percentage; zero when the baseline is missing or zero.
	ErrorRateDelta *float64 `expr:"error_rate_delta" json:"error_rate_delta"`
	// Relative change in served p95 latency against the preceding rollup window, as a
	// percentage; zero when the baseline is missing or zero.
	P95Delta *float64 `expr:"p95_delta" json:"p95_delta"`
	// Relative change in span count against the preceding rollup window, as a
	// percentage. Negative when traffic drops; zero when the baseline is missing
	// or zero.
	ThroughputDelta float64 `expr:"throughput_delta" json:"throughput_delta"`
	// The service name being evaluated, as a string. Compare it when one rule
	// needs to behave differently for one service.
	Service string `expr:"service" json:"service"`
	// The namespace of the service being evaluated.
	Namespace string `expr:"namespace" json:"namespace"`
}

// Summary aggregates alert state counts.
type Summary struct {
	Firing   int `json:"firing"`
	Pending  int `json:"pending"`
	Resolved int `json:"resolved"`
}

// ActionContext is passed to webhook templates and delivery logic.
type ActionContext struct {
	Rule  Rule      `json:"rule"`
	Alert Alert     `json:"alert"`
	Env   Env       `json:"env"`
	Event string    `json:"event"`
	Time  time.Time `json:"time"`
}
