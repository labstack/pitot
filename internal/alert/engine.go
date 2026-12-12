package alert

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"maps"
	"regexp"
	"runtime/debug"
	"slices"

	"strings"
	"sync"
	"time"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/intelligence"
	"github.com/labstack/pitot/internal/rollupsql"
)

const pruneHistDays = 7

// Engine drives the alert evaluation loop.
type Engine struct {
	store       *Store
	duck        *engine.Duck // may be nil in tests
	getSnapshot func() *intelligence.Snapshot
	mu          sync.RWMutex
	programs    map[string]*Program // rule ID → compiled program
	interval    time.Duration
	histDays    int
	lastPrune   time.Time
	envOverride map[serviceTarget]Env   // for testing — bypasses DuckDB query
	afterList   func()                  // for testing — runs once a tick has listed its rules
	emailHeld   map[string]emailOutcome // outcomes the database refused; worker-owned
	email       *EmailConfig            // nil without SMTP
	now         func() time.Time        // for testing — the email clock
}

// NewEngine creates an Engine ready to Run.
func NewEngine(
	store *Store,
	duck *engine.Duck,
	detector *intelligence.Detector,
	interval time.Duration,
	histDays int,
) *Engine {
	var getSnapshot func() *intelligence.Snapshot
	if detector != nil {
		getSnapshot = detector.LatestSnapshot
	}
	return &Engine{
		store:       store,
		duck:        duck,
		getSnapshot: getSnapshot,
		programs:    make(map[string]*Program),
		interval:    interval,
		histDays:    histDays,
	}
}

// ReplaceRule serializes edits with evaluation. Webhooks run only after the
// new rule, retired episodes, and queued resolve emails commit together.
func (e *Engine) ReplaceRule(rule Rule) (Rule, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	updated, resolved, err := e.store.replaceRule(rule, e.emailRecipients(rule), e.clock())
	if err != nil {
		return Rule{}, err
	}
	delete(e.programs, rule.ID)
	for _, a := range resolved {
		e.fireWebhookAsync(updated, a, Env{Namespace: a.Namespace, Service: a.Service}, "resolved")
	}
	return updated, nil
}

// RemoveRule invalidates a program captured by a tick before deletion.
func (e *Engine) RemoveRule(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.programs, id)
}

// Run starts the evaluation ticker. It blocks until ctx is cancelled.
func (e *Engine) Run(ctx context.Context) {
	if e.interval <= 0 {
		slog.Error("alert: evaluation interval must be positive", "interval", e.interval)
		return
	}
	if e.email != nil {
		go e.runEmail(ctx)
	} else {
		e.failUndeliverableEmail(ctx)
	}

	ticker := time.NewTicker(e.interval)
	defer ticker.Stop()

	// Evaluate once immediately so alerts fire quickly after startup.
	e.safeEvaluateOnce(ctx)

	for {
		select {
		case <-ticker.C:
			e.safeEvaluateOnce(ctx)
			e.pruneOldAlerts()
		case <-ctx.Done():
			return
		}
	}
}

// ---- internal ----

func (e *Engine) safeEvaluateOnce(ctx context.Context) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("alert: engine panic", "panic", r, "stack", string(debug.Stack()))
		}
	}()
	e.evaluateOnce(ctx)
}

func (e *Engine) evaluateOnce(ctx context.Context) {
	rules, programs, err := e.tickRules()
	if err != nil {
		slog.Error("alert: list enabled rules", "err", err)
		return
	}
	if e.afterList != nil {
		e.afterList()
	}
	if len(rules) == 0 {
		return
	}

	// Every transition of a tick happens at the tick's start, so holds are
	// measured between ticks however long reading the data takes.
	now := time.Now()
	envs := e.buildEnvs(ctx)
	if envs == nil {
		return // DuckDB error — skip evaluation entirely, don't false-fire
	}

	for _, rule := range rules {
		e.evaluateRule(rule, programs[rule.ID], envs, now)
	}
}

// evaluateRule runs one rule's transitions under the read lock, so a rule
// disabled meanwhile is either skipped or cleaned up after them.
func (e *Engine) evaluateRule(rule Rule, prog *Program, envs *evaluationEnvs, now time.Time) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	if prog == nil || e.programs[rule.ID] != prog {
		// Stopped, or compilation already logged the error.
		return
	}
	targets, err := e.resolveTargets(rule, envs.services, prog.outbound)
	if err != nil {
		slog.Error("alert: read open targets", "rule", rule.ID, "err", err)
		return
	}
	for _, target := range targets {
		env, seen := envs.environment(target)
		if !seen || !prog.hasData(env) {
			e.resetPendingHold(rule.ID, target)
			continue
		}
		triggered, evalErr := SafeEval(prog, env)
		if evalErr != nil {
			slog.Warn("alert: eval error", "rule", rule.ID, "service", target.service, "namespace", target.namespace, "err", evalErr)
			triggered = false
		}
		e.transition(rule, triggered, env, now)
	}
}

// Missing data breaks a pending hold. Firing episodes stay open until a
// later evaluation with the rule's required data can determine whether they should resolve.
func (e *Engine) resetPendingHold(ruleID string, target serviceTarget) {
	a, err := e.store.GetAlert(ruleID, target.namespace, target.service)
	if errors.Is(err, ErrNotFound) {
		return
	}
	if err != nil {
		slog.Error("alert: get alert during missing data", "rule", ruleID, "namespace", target.namespace, "service", target.service, "err", err)
		return
	}
	if a.State == "pending" {
		if err := e.store.DeleteAlert(a.ID); err != nil {
			slog.Error("alert: reset pending hold", "rule", ruleID, "namespace", target.namespace, "service", target.service, "err", err)
		}
	}
}

// Capture each rule and its program together. Edits invalidate the captured
// program while DuckDB is reading the environments for this tick.
func (e *Engine) tickRules() ([]Rule, map[string]*Program, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	rules, err := e.store.ListEnabledRules()
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rules {
		if _, ok := e.programs[r.ID]; ok {
			continue
		}
		prog, err := CompileExpression(r.Expression)
		if err != nil {
			slog.Error("alert: compile expression", "rule", r.ID, "err", err)
			continue
		}
		e.programs[r.ID] = prog
	}
	return rules, maps.Clone(e.programs), nil
}

type serviceTarget struct{ namespace, service string }

// Every target in an evaluation shares one detector snapshot, including silent targets.
type evaluationEnvs struct {
	services    map[serviceTarget]Env
	healthScore float64
}

func (envs *evaluationEnvs) environment(t serviceTarget) (Env, bool) {
	env, seen := envs.services[t]
	env.HealthScore = envs.healthScore
	env.Namespace, env.Service = t.namespace, t.service
	return env, seen
}

func (r Rule) matches(t serviceTarget) bool {
	return (r.Namespace == "" || r.Namespace == t.namespace) &&
		(r.Service == "" || r.Service == "*" || r.Service == t.service)
}

// Explicit targets exist even before the first sample. Wildcards discover
// targets from current telemetry and retain them while an episode is open.
func (e *Engine) resolveTargets(rule Rule, envs map[serviceTarget]Env, includeOutboundOnly bool) ([]serviceTarget, error) {
	rule.Namespace = ruleNamespace(rule.Namespace)
	if rule.Namespace != "" && rule.Service != "" && rule.Service != "*" {
		return []serviceTarget{{rule.Namespace, rule.Service}}, nil
	}
	targets := make(map[serviceTarget]struct{})
	for target, env := range envs {
		if (includeOutboundOnly || env.ErrorRate != nil) && rule.matches(target) {
			targets[target] = struct{}{}
		}
	}
	if rule.ID != "" && e.store != nil {
		open, err := e.store.q.ListOpenRuleAlerts(context.Background(), rule.ID)
		if err != nil {
			return nil, err
		}
		for _, a := range open {
			target := serviceTarget{a.Namespace, a.Service}
			if rule.matches(target) {
				targets[target] = struct{}{}
			}
		}
	}
	result := slices.Collect(maps.Keys(targets))
	slices.SortFunc(result, func(a, b serviceTarget) int {
		return cmp.Or(cmp.Compare(a.namespace, b.namespace), cmp.Compare(a.service, b.service))
	})
	return result, nil
}

// holdSlack absorbs ticker delivery jitter, so a hold that ends on a tick
// fires on that tick.
const holdSlack = time.Second

// transition implements the alert state machine for one rule, namespace and service at
// the evaluation time now. created_at marks when the current pending or firing
// episode began.
func (e *Engine) transition(rule Rule, triggered bool, env Env, now time.Time) {
	svc := env.Service
	nowStr := now.Format(time.RFC3339)
	began := formatStoredTime(now)

	existing, err := e.store.GetAlert(rule.ID, env.Namespace, svc)
	noAlert := errors.Is(err, ErrNotFound)
	if err != nil && !noAlert {
		slog.Error("alert: get alert", "rule", rule.ID, "service", svc, "err", err)
		return
	}

	switch {
	case noAlert && triggered && rule.ForSeconds == 0:
		// Immediately firing.
		a := Alert{
			RuleID:          rule.ID,
			Namespace:       env.Namespace,
			Service:         svc,
			State:           "firing",
			Value:           primaryValue(rule, env),
			FiredAt:         nowStr,
			LastEvaluatedAt: nowStr,
			CreatedAt:       began,
		}
		saved, upsertErr := e.saveAlert(rule, a, "firing")
		if upsertErr != nil {
			slog.Error("alert: upsert firing", "rule", rule.ID, "service", svc, "err", upsertErr)
			return
		}
		e.fireWebhookAsync(rule, saved, env, "firing")

	case noAlert && triggered && rule.ForSeconds > 0:
		// Enter pending state; wait for the for-duration to elapse.
		a := Alert{
			RuleID:          rule.ID,
			Namespace:       env.Namespace,
			Service:         svc,
			State:           "pending",
			Value:           primaryValue(rule, env),
			LastEvaluatedAt: nowStr,
			CreatedAt:       began,
		}
		if _, upsertErr := e.store.UpsertAlert(a); upsertErr != nil {
			slog.Error("alert: upsert pending", "rule", rule.ID, "service", svc, "err", upsertErr)
		}

	case noAlert && !triggered:
		// Nothing to do.

	case !noAlert && existing.State == "pending" && triggered:
		// Check whether the for-duration has elapsed.
		createdAt, parseErr := parseStoredTime(existing.CreatedAt)
		if parseErr != nil {
			slog.Error("alert: invalid created_at, skipping", "rule", rule.ID, "service", svc, "created_at", existing.CreatedAt, "err", parseErr)
			return
		}
		forDuration := time.Duration(rule.ForSeconds) * time.Second
		if now.Sub(createdAt)+holdSlack >= forDuration {
			// Promote to firing.
			existing.State = "firing"
			existing.FiredAt = nowStr
			existing.LastEvaluatedAt = nowStr
			saved, upsertErr := e.saveAlert(rule, existing, "firing")
			if upsertErr != nil {
				slog.Error("alert: promote to firing", "rule", rule.ID, "service", svc, "err", upsertErr)
				return
			}
			e.fireWebhookAsync(rule, saved, env, "firing")
		} else {
			// Still waiting.
			existing.LastEvaluatedAt = nowStr
			if _, upsertErr := e.store.UpsertAlert(existing); upsertErr != nil {
				slog.Error("alert: update pending last_evaluated_at", "rule", rule.ID, "service", svc, "err", upsertErr)
			}
		}

	case !noAlert && existing.State == "pending" && !triggered:
		// False alarm — delete the pending alert.
		if delErr := e.store.DeleteAlert(existing.ID); delErr != nil {
			slog.Error("alert: delete false-alarm pending", "rule", rule.ID, "service", svc, "err", delErr)
		}

	case !noAlert && existing.State == "firing" && triggered:
		// Already firing; send repeat notification if repeat_interval has elapsed.
		existing.LastEvaluatedAt = nowStr
		existing.Value = primaryValue(rule, env)
		if rule.RepeatIntervalS > 0 {
			ref := existing.RepeatedAt
			if ref == "" {
				ref = existing.FiredAt
			}
			refTime, parseErr := time.Parse(time.RFC3339, ref)
			if parseErr != nil {
				slog.Error("alert: invalid ref timestamp for repeat", "rule", rule.ID, "service", svc, "ref", ref, "err", parseErr)
			}
			repeatInterval := time.Duration(rule.RepeatIntervalS) * time.Second
			if parseErr == nil && now.Sub(refTime) >= repeatInterval {
				existing.RepeatedAt = nowStr
				saved, upsertErr := e.saveAlert(rule, existing, "reminder")
				if upsertErr != nil {
					slog.Error("alert: update repeated_at", "rule", rule.ID, "service", svc, "err", upsertErr)
					return
				}
				e.fireWebhookAsync(rule, saved, env, "reminder")
				return
			}
		}
		if _, upsertErr := e.store.UpsertAlert(existing); upsertErr != nil {
			slog.Error("alert: update firing last_evaluated_at", "rule", rule.ID, "service", svc, "err", upsertErr)
		}

	case !noAlert && existing.State == "firing" && !triggered:
		// Condition cleared — resolve.
		existing.State = "resolved"
		existing.ResolvedAt = nowStr
		existing.LastEvaluatedAt = nowStr
		saved, upsertErr := e.saveAlert(rule, existing, resolveEvent(rule))
		if upsertErr != nil {
			slog.Error("alert: resolve alert", "rule", rule.ID, "service", svc, "err", upsertErr)
			return
		}
		if rule.NotifyOnResolve {
			e.fireWebhookAsync(rule, saved, env, "resolved")
		}

	case !noAlert && existing.State == "resolved" && triggered:
		// Re-fire from resolved state — respect cooldown_s if set.
		if rule.CooldownS > 0 && existing.ResolvedAt != "" {
			resolvedAt, parseErr := time.Parse(time.RFC3339, existing.ResolvedAt)
			if parseErr == nil && now.Sub(resolvedAt) < time.Duration(rule.CooldownS)*time.Second {
				// Still in cooldown — update last_evaluated_at but don't re-fire.
				existing.LastEvaluatedAt = nowStr
				if _, upsertErr := e.store.UpsertAlert(existing); upsertErr != nil {
					slog.Error("alert: update cooldown last_evaluated_at", "rule", rule.ID, "service", svc, "err", upsertErr)
				}
				return
			}
		}

		// A new episode gets its own row; the resolved one stays in history.
		a := Alert{
			RuleID:          rule.ID,
			Namespace:       env.Namespace,
			Service:         svc,
			Value:           primaryValue(rule, env),
			LastEvaluatedAt: nowStr,
			CreatedAt:       began,
		}
		if rule.ForSeconds == 0 {
			a.State = "firing"
			a.FiredAt = nowStr
			saved, upsertErr := e.saveAlert(rule, a, "firing")
			if upsertErr != nil {
				slog.Error("alert: re-fire from resolved", "rule", rule.ID, "service", svc, "err", upsertErr)
				return
			}
			e.fireWebhookAsync(rule, saved, env, "firing")
		} else {
			// Enter pending again.
			a.State = "pending"
			if _, upsertErr := e.store.UpsertAlert(a); upsertErr != nil {
				slog.Error("alert: re-pend from resolved", "rule", rule.ID, "service", svc, "err", upsertErr)
			}
		}
	}
}

var (
	quoted   = regexp.MustCompile(`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`)
	variable = regexp.MustCompile(`\b(error_rate_delta|p95_delta|throughput_delta|call_error_rate|error_rate|p50|p95|throughput|log_count|z_score|health_score)\b`)
)

// primaryValue is the first numeric variable the expression reads, outside
// string literals; the UI names and formats the value by the same rule.
func primaryValue(rule Rule, env Env) float64 {
	name := variable.FindString(quoted.ReplaceAllString(rule.Expression, `""`))
	value, _ := celActivation(env)[name].(float64)
	return value
}

// TestResult is one service's dry run of a rule.
type TestResult struct {
	Namespace string `json:"namespace"`
	Service   string `json:"service"`
	Triggered bool   `json:"triggered"`
	Error     string `json:"error,omitempty"`
	// NoData marks a target missing the span data needed by the rule.
	NoData bool `json:"no_data,omitempty"`
	Env    *Env `json:"env"`
}

var errCurrentData = errors.New("current data could not be read")

// Test evaluates a rule against current data without changing any alert.
func (e *Engine) Test(ctx context.Context, rule Rule) ([]TestResult, error) {
	prog, err := CompileExpression(rule.Expression)
	if err != nil {
		return nil, err
	}
	envs := e.buildEnvs(ctx)
	if envs == nil {
		return nil, errCurrentData
	}
	results := []TestResult{}
	targets, err := e.resolveTargets(rule, envs.services, prog.outbound)
	if err != nil {
		return nil, err
	}
	for _, target := range targets {
		env, seen := envs.environment(target)
		result := TestResult{Namespace: target.namespace, Service: target.service, NoData: !seen || !prog.hasData(env)}
		if !result.NoData {
			result.Env = &env
			result.Triggered, err = SafeEval(prog, env)
			if err != nil {
				result.Error = err.Error()
			}
		}
		results = append(results, result)
	}
	return results, nil
}

// resolveEvent is the event a resolve notifies, or empty when the rule does not
// notify on resolve.
func resolveEvent(rule Rule) string {
	if rule.NotifyOnResolve {
		return "resolved"
	}
	return ""
}

// fireWebhookAsync fires the webhook for an alert in a goroutine and updates delivery status.
// A rule delivering only by email has no webhook result to record; the email
// worker reports on the alert instead.
func (e *Engine) fireWebhookAsync(rule Rule, alert Alert, env Env, event string) {
	if strings.TrimSpace(rule.WebhookURL) == "" && len(e.emailRecipients(rule)) > 0 {
		return
	}
	go func() {
		defer func() {
			if r := recover(); r != nil {
				slog.Error("alert: webhook goroutine panic", "rule", rule.ID, "service", alert.Service, "panic", r, "stack", string(debug.Stack()))
			}
		}()
		ctx := ActionContext{
			Rule:  rule,
			Alert: alert,
			Env:   env,
			Event: event,
			Time:  time.Now(),
		}
		status, err := FireWebhook(rule, ctx)
		if err != nil {
			slog.Warn("alert: webhook delivery", "rule", rule.ID, "service", alert.Service, "event", event, "err", err)
		}
		now := time.Now().Format(time.RFC3339)
		if updateErr := e.store.UpdateDeliveryStatus(alert.ID, status, now); updateErr != nil {
			slog.Error("alert: update delivery status", "rule", rule.ID, "service", alert.Service, "err", updateErr)
		}
	}()
}

const currentAlertWindow = `bucket >= (SELECT bucket FROM latest) - INTERVAL '5 minutes' AND bucket <= now()::TIMESTAMP_NS`
const previousAlertWindow = `bucket >= (SELECT bucket FROM latest) - INTERVAL '10 minutes' AND bucket < (SELECT bucket FROM latest) - INTERVAL '5 minutes'`

var envSQL = `WITH latest AS (
   -- Prefer the current minute when it has data. Otherwise use the last
   -- complete minute, including when every namespace has gone silent.
   SELECT greatest(max(bucket), date_trunc('minute',now()::TIMESTAMP_NS) - INTERVAL '1 minute') AS bucket
   FROM service_rollup WHERE service <> '' AND bucket >= date_trunc('minute',now()::TIMESTAMP_NS)
     AND bucket <= now()::TIMESTAMP_NS
  ), current_spans AS (` + rollupsql.NamespaceServiceWindow(currentAlertWindow, "") + `),
  current_services AS (SELECT namespace,service,coalesce(sum(log_count),0)::DOUBLE AS log_count FROM service_rollup
   WHERE service<>'' AND ` + currentAlertWindow + ` GROUP BY namespace,service),
  current AS (SELECT namespace,service,served_spans,error_rate,call_error_rate,
   CASE WHEN served_spans>0 THEN p50 END AS p50,CASE WHEN served_spans>0 THEN p95 END AS p95,
   spans::DOUBLE AS throughput,coalesce(log_count,0) AS log_count
   FROM current_spans LEFT JOIN current_services USING(namespace,service) WHERE served_spans>0 OR call_error_rate IS NOT NULL),
  previous AS (` + rollupsql.NamespaceServiceWindow(previousAlertWindow, "") + `)
  SELECT c.namespace,c.service,c.error_rate,c.call_error_rate,c.p50,c.p95,c.throughput,c.log_count,
   CASE WHEN c.served_spans>0 THEN coalesce((c.error_rate-p.error_rate)/nullif(p.error_rate,0)*100,0) END,
   CASE WHEN c.served_spans>0 THEN coalesce((c.p95-p.p95)/nullif(CASE WHEN p.served_spans>0 THEN p.p95 END,0)*100,0) END,
   coalesce((c.throughput-p.spans)/nullif(p.spans,0)*100,0)
  FROM current c LEFT JOIN previous p USING(namespace,service)`

// buildEnvs captures instance health and the per-target rollups for one evaluation.
func (e *Engine) buildEnvs(ctx context.Context) *evaluationEnvs {
	var snapshot *intelligence.Snapshot
	if e.getSnapshot != nil {
		snapshot = e.getSnapshot()
	}
	envs := &evaluationEnvs{services: e.envOverride}
	if snapshot != nil {
		envs.healthScore = snapshot.HealthScore
	}
	if e.envOverride != nil || e.duck == nil {
		return envs
	}

	// A fixed statement over the rollup cache: the typed read path, not the
	// untrusted-SQL one.
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	rows, err := e.duck.QueryContext(ctx, envSQL)
	if err != nil {
		slog.Error("alert: buildEnvs query failed", "err", err)
		return nil
	}
	defer rows.Close()

	zScores := map[serviceTarget]float64{}
	if snapshot != nil {
		for _, a := range snapshot.Anomalies {
			// Use the max absolute z-score across all anomalies per service.
			target := serviceTarget{a.Namespace, a.ServiceName}
			if existing, ok := zScores[target]; !ok || abs(a.ZScore) > abs(existing) {
				zScores[target] = a.ZScore
			}
		}
	}

	envs.services = make(map[serviceTarget]Env)
	for rows.Next() {
		var env Env
		if err := rows.Scan(&env.Namespace, &env.Service, &env.ErrorRate, &env.CallErrorRate, &env.P50, &env.P95, &env.Throughput, &env.LogCount,
			&env.ErrorRateDelta, &env.P95Delta, &env.ThroughputDelta); err != nil {
			slog.Error("alert: buildEnvs scan failed", "err", err)
			return nil
		}
		target := serviceTarget{env.Namespace, env.Service}
		env.ZScore = zScores[target]
		envs.services[target] = env
	}
	if err := rows.Err(); err != nil {
		slog.Error("alert: buildEnvs query failed", "err", err)
		return nil
	}
	return envs
}

// pruneOldAlerts deletes resolved alerts older than histDays.
// Runs at most once per hour to avoid unnecessary SQLite churn.
func (e *Engine) pruneOldAlerts() {
	if time.Since(e.lastPrune) < time.Hour {
		return
	}
	days := e.histDays
	if days <= 0 {
		days = pruneHistDays
	}
	n, err := e.store.PruneResolved(days)
	if err != nil {
		slog.Warn("alert: prune resolved", "err", err)
		return
	}
	if err := e.store.pruneEmailDeliveries(days, time.Now()); err != nil {
		slog.Warn("alert: prune email deliveries", "err", err)
		return
	}
	e.lastPrune = time.Now()
	if n > 0 {
		slog.Info("alert: pruned resolved alerts", "count", n)
	}
}

// abs returns the absolute value of f.
func abs(f float64) float64 {
	if f < 0 {
		return -f
	}
	return f
}

// storedTimeLayout is RFC 3339 in UTC with all nine fraction digits, so
// stored episode starts sort as text.
const storedTimeLayout = "2006-01-02T15:04:05.000000000Z07:00"

// formatStoredTime writes an episode start as the store keeps it.
func formatStoredTime(t time.Time) string {
	return t.UTC().Format(storedTimeLayout)
}

// parseStoredTime reads a time the engine or store wrote (RFC 3339).
func parseStoredTime(value string) (time.Time, error) {
	return time.Parse(time.RFC3339, value)
}
