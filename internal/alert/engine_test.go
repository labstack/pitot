package alert

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	appstore "github.com/labstack/pitot/internal/store"
)

// newTestEngine creates an Engine and Store backed by an in-memory SQLite DB.
func newTestEngine(t *testing.T) (*Engine, *Store) {
	t.Helper()
	sqlite, err := appstore.NewSQLite(":memory:")
	if err != nil {
		t.Fatalf("NewSQLite: %v", err)
	}
	t.Cleanup(func() { sqlite.Close() })
	store := NewStore(sqlite.DB)
	engine := &Engine{
		store:    store,
		programs: make(map[string]*Program),

		interval: 30 * time.Second,
	}
	return engine, store
}

// makeTestRule creates a rule in the store with the given expression and for-seconds.
func makeTestRule(t *testing.T, s *Store, expr string, forSeconds int) Rule {
	t.Helper()
	r := Rule{
		Name:            "test-rule",
		Enabled:         true,
		Service:         "svc-a",
		Expression:      expr,
		ForSeconds:      forSeconds,
		RepeatIntervalS: 3600,
	}
	created, err := s.CreateRule(r)
	if err != nil {
		t.Fatalf("CreateRule: %v", err)
	}
	return created
}

// TestEngine_Transition_NoneToFiring verifies that a rule with for=0 fires immediately.
func TestEngine_Transition_NoneToFiring(t *testing.T) {
	eng, store := newTestEngine(t)

	rule := makeTestRule(t, store, "error_rate > 0.1", 0)

	env := Env{Service: "svc-a", ErrorRate: new(0.5)}

	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)

	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert: %v", err)
	}
	if a.State != "firing" {
		t.Errorf("State = %q, want %q", a.State, "firing")
	}
	if a.FiredAt == "" {
		t.Error("FiredAt should be set")
	}
}

// TestEngine_Transition_NoneToPending verifies that a rule with for>0 starts as pending.
func TestEngine_Transition_NoneToPending(t *testing.T) {
	eng, store := newTestEngine(t)

	rule := makeTestRule(t, store, "error_rate > 0.1", 60)

	env := Env{Service: "svc-a", ErrorRate: new(0.5)}

	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)

	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert: %v", err)
	}
	if a.State != "pending" {
		t.Errorf("State = %q, want %q", a.State, "pending")
	}
	if a.FiredAt != "" {
		t.Errorf("FiredAt should be empty in pending state, got %q", a.FiredAt)
	}
}

// TestEngine_Transition_PendingClears verifies that a pending alert is deleted when
// the condition clears before the for-duration elapses.
func TestEngine_Transition_PendingClears(t *testing.T) {
	eng, store := newTestEngine(t)

	rule := makeTestRule(t, store, "error_rate > 0.1", 60)

	env := Env{Service: "svc-a", ErrorRate: new(0.5)}

	// First transition: condition true → pending.
	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)

	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert after pending: %v", err)
	}
	if a.State != "pending" {
		t.Fatalf("expected pending, got %q", a.State)
	}

	// Second transition: condition clears → alert should be deleted.
	eng.transition(rule, false, env, time.Now(), *env.ErrorRate)

	_, err = store.GetAlert(rule.ID, "", "svc-a")
	if err == nil {
		t.Error("GetAlert should return error after pending alert is deleted")
	}
}

// TestEngine_Transition_FiringToResolved verifies that a firing alert transitions to resolved.
func TestEngine_Transition_FiringToResolved(t *testing.T) {
	eng, store := newTestEngine(t)

	rule := makeTestRule(t, store, "error_rate > 0.1", 0)
	rule.NotifyOnResolve = true

	env := Env{Service: "svc-a", ErrorRate: new(0.5)}

	// Fire it.
	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)

	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert: %v", err)
	}
	if a.State != "firing" {
		t.Fatalf("expected firing, got %q", a.State)
	}

	// Resolve it.
	envClear := Env{Service: "svc-a", ErrorRate: new(0.01)}
	eng.transition(rule, false, envClear, time.Now(), *envClear.ErrorRate)

	a, err = store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert after resolve: %v", err)
	}
	if a.State != "resolved" {
		t.Errorf("State = %q, want %q", a.State, "resolved")
	}
	if a.ResolvedAt == "" {
		t.Error("ResolvedAt should be set")
	}
}

// Each firing episode keeps its own row: firing again after a resolve starts
// a new alert and leaves the resolved one in history.
func TestEngineRefireKeepsEachEpisode(t *testing.T) {
	eng, store := newTestEngine(t)
	rule := makeTestRule(t, store, "error_rate > 0.1", 0)
	env := Env{Service: "svc-a", ErrorRate: new(0.5)}
	start := time.Now().Add(-time.Hour)
	at := func(s int) time.Time { return start.Add(time.Duration(s) * time.Second) }
	eng.transition(rule, true, env, at(0), *env.ErrorRate)
	eng.transition(rule, false, env, at(60), *env.ErrorRate)
	eng.transition(rule, true, env, at(120), *env.ErrorRate)
	eng.transition(rule, false, env, at(180), *env.ErrorRate)
	eng.transition(rule, true, env, at(240), *env.ErrorRate)
	all, err := store.ListAlerts("", "", "", rule.ID)
	if err != nil {
		t.Fatal(err)
	}
	var states []string
	for _, a := range all {
		states = append(states, a.State)
	}
	if strings.Join(states, ",") != "firing,resolved,resolved" {
		t.Fatalf("episodes newest first = %v, want firing,resolved,resolved", states)
	}
	if all[1].ID == all[2].ID || all[0].ID == all[1].ID {
		t.Fatalf("episodes share an id: %+v", all)
	}
	if a, err := store.GetAlert(rule.ID, "", "svc-a"); err != nil || a.ID != all[0].ID {
		t.Fatalf("GetAlert = %+v, %v; want the open episode", a, err)
	}
}

func TestTickCompilesEnabledRules(t *testing.T) {
	eng, store := newTestEngine(t)

	rule, err := store.CreateRule(Rule{
		Name:       "compile-test",
		Enabled:    true,
		Expression: "p95 > 500",
	})
	if err != nil {
		t.Fatalf("CreateRule: %v", err)
	}

	if _, _, err := eng.tickRules(); err != nil {
		t.Fatal(err)
	}

	if _, ok := eng.programs[rule.ID]; !ok {
		t.Errorf("expected programs[%q] to be set before evaluation", rule.ID)
	}
}

// TestEngine_ResolveServices_Wildcard verifies '*' matches all envs.
func TestEngine_ResolveServices_Wildcard(t *testing.T) {
	eng, _ := newTestEngine(t)

	rule := Rule{Service: "*"}
	envs := map[serviceTarget]Env{
		{"", "svc-a"}: {ErrorRate: new(0.0)},
		{"", "svc-b"}: {ErrorRate: new(0.0)},
		{"", "svc-c"}: {ErrorRate: new(0.0)},
	}

	svcs, err := eng.resolveTargets(rule, envs, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(svcs) != 3 {
		t.Errorf("len = %d, want 3", len(svcs))
	}
	// Should be sorted.
	for i, expected := range []string{"svc-a", "svc-b", "svc-c"} {
		if svcs[i].service != expected {
			t.Errorf("svcs[%d] = %q, want %q", i, svcs[i], expected)
		}
	}
}

// TestEngine_ResolveServices_Specific verifies a named service is returned alone.
func TestEngine_ResolveServices_Specific(t *testing.T) {
	eng, _ := newTestEngine(t)

	rule := Rule{Service: "svc-b"}
	envs := map[serviceTarget]Env{
		{"", "svc-a"}: {ErrorRate: new(0.0)},
		{"", "svc-b"}: {ErrorRate: new(0.0)},
		{"", "svc-c"}: {ErrorRate: new(0.0)},
	}

	svcs, err := eng.resolveTargets(rule, envs, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(svcs) != 1 {
		t.Fatalf("len = %d, want 1", len(svcs))
	}
	if svcs[0].service != "svc-b" {
		t.Errorf("svcs[0] = %q, want %q", svcs[0], "svc-b")
	}
}

// TestEngine_RunOnce sets envOverride and calls evaluateOnce to verify an alert is created.
func TestEngine_RunOnce(t *testing.T) {
	eng, store := newTestEngine(t)

	rule, err := store.CreateRule(Rule{
		Name:       "run-once-rule",
		Enabled:    true,
		Service:    "api",
		Expression: "error_rate > 0.05",
		ForSeconds: 0,
	})
	if err != nil {
		t.Fatalf("CreateRule: %v", err)
	}

	eng.envOverride = map[serviceTarget]Env{
		{"", "api"}: {Service: "api", ErrorRate: new(0.20)},
	}

	eng.evaluateOnce(context.Background())

	a, err := store.GetAlert(rule.ID, "", "api")
	if err != nil {
		t.Fatalf("GetAlert: %v", err)
	}
	if a.State != "firing" {
		t.Errorf("State = %q, want %q", a.State, "firing")
	}
}

func TestEngineRunReturnsForNonPositiveInterval(t *testing.T) {
	engine := NewEngine(nil, nil, nil, 0, 0)
	engine.Run(context.Background())
}

// TestEngine_Transition_PendingPromotes verifies that a pending alert fires once
// its hold time has passed. SQLite writes created_at as "2006-01-02 15:04:05".
func TestEngine_Transition_PendingPromotes(t *testing.T) {
	sqlite, err := appstore.NewSQLite(":memory:")
	if err != nil {
		t.Fatalf("NewSQLite: %v", err)
	}
	t.Cleanup(func() { sqlite.Close() })
	store := NewStore(sqlite.DB)
	eng := &Engine{store: store, programs: make(map[string]*Program), interval: 30 * time.Second}
	rule := makeTestRule(t, store, "error_rate > 0.1", 60)
	env := Env{Service: "svc-a", ErrorRate: new(0.5)}
	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)
	if _, err := sqlite.DB.Exec(`UPDATE alerts SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 minutes') WHERE rule_id = ?`, rule.ID); err != nil {
		t.Fatal(err)
	}
	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)
	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert: %v", err)
	}
	if a.State != "firing" || a.FiredAt == "" {
		t.Fatalf("alert = %+v, want firing", a)
	}
}

func TestPrimaryValue(t *testing.T) {
	env := Env{ErrorRate: new(0.2), CallErrorRate: new(0.4), P95: new(300.0), Throughput: 40, LogCount: 1200, ThroughputDelta: -60, ZScore: 3}
	cases := []struct {
		expr string
		name string
		want float64
	}{
		{"log_count > 1000", "log_count", 1200},
		{"throughput_delta < -50", "throughput_delta", -60},
		{"p95 > 200 && error_rate > 0.1", "p95", 300},
		{"service == \"p95\" && error_rate > 0.1", "error_rate", 0.2},
		{"// p95 > 500\nerror_rate > 0.05", "error_rate", 0.2},
		{"throughput > 10 && error_rate > 0.1", "throughput", 40},
		{"z_score > 2", "z_score", 3},
		{"[1.0].exists(p95, p95 > 0) && error_rate > 0.1", "error_rate", 0.2},
		{"[1].exists(call_error_rate, call_error_rate > 0) && error_rate > 0.1", "error_rate", 0.2},
		{"[1].exists(error_rate, .call_error_rate > error_rate) || error_rate > 0.1", "call_error_rate", 0.4},
	}
	for _, tc := range cases {
		prog, err := CompileExpression(tc.expr)
		if err != nil {
			t.Fatalf("compile %q: %v", tc.expr, err)
		}
		if got := prog.PrimaryVariable(); got != tc.name {
			t.Errorf("PrimaryVariable(%q) = %q, want %q", tc.expr, got, tc.name)
		}
		if got := prog.primaryValue(env); got != tc.want {
			t.Errorf("primaryValue(%q) = %v, want %v", tc.expr, got, tc.want)
		}
	}
}

func TestFiringValueUsesGlobalMetricOutsideMacro(t *testing.T) {
	eng, store := newTestEngine(t)
	rule := makeTestRule(t, store, "[1].exists(call_error_rate, call_error_rate > 0) && error_rate > 0.1", 0)
	eng.envOverride = map[serviceTarget]Env{{"", "svc-a"}: {ErrorRate: new(1.0)}}
	eng.evaluateOnce(t.Context())
	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil || a.State != "firing" || a.Value != 1 {
		t.Fatalf("alert = %+v, %v; want firing with value 1", a, err)
	}
}

// A zero value is a measurement, not a missing one.
func TestAlertJSONKeepsZeroValue(t *testing.T) {
	data, err := json.Marshal(Alert{State: "firing"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"value":0`) {
		t.Errorf("Alert JSON = %s, want value 0", data)
	}
}

// A test reports which services have no recent telemetry, with the measured values of the rest.
func TestEngineTestMarksServicesWithoutData(t *testing.T) {
	eng, _ := newTestEngine(t)
	eng.envOverride = map[serviceTarget]Env{{"", "checkout"}: {Service: "checkout", ErrorRate: new(0.2)}}
	results, err := eng.Test(context.Background(), Rule{Namespace: "default", Service: "checkuot", Expression: "error_rate > 0.1"})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 || !results[0].NoData || results[0].Triggered {
		t.Fatalf("misspelled service = %+v, want one result without data", results)
	}
	results, err = eng.Test(context.Background(), Rule{Expression: "error_rate > 0.1"})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 || results[0].NoData || !results[0].Triggered || *results[0].Env.ErrorRate != 0.2 {
		t.Fatalf("all services = %+v, want checkout firing with its values", results)
	}
	if data, _ := json.Marshal(results[0]); !strings.Contains(string(data), `"env":{"error_rate":0.2,`) {
		t.Errorf("result JSON = %s, want env keyed by variable name", data)
	}
}

// A hold is measured between evaluation ticks, not from when SQLite stored
// the pending row: a slow evaluation must not push firing to the next tick.
func TestEngineHoldFiresOnTheTickItEnds(t *testing.T) {
	eng, store := newTestEngine(t)
	rule := makeTestRule(t, store, "error_rate > 0.1", 90)
	env := Env{Service: "svc-a", ErrorRate: new(0.5)}
	start := time.Now().Add(-time.Hour)
	state := func(at time.Time) string {
		t.Helper()
		eng.transition(rule, true, env, at, *env.ErrorRate)
		a, err := store.GetAlert(rule.ID, "", "svc-a")
		if err != nil {
			t.Fatalf("GetAlert: %v", err)
		}
		return a.State
	}
	for i, want := range []string{"pending", "pending", "pending", "firing"} {
		// The ticker delivers the last tick a little earlier than the first.
		at := start.Add(time.Duration(i) * 30 * time.Second)
		if i == 3 {
			at = at.Add(-time.Millisecond)
		}
		if got := state(at); got != want {
			t.Fatalf("tick %d: state = %q, want %q", i, got, want)
		}
	}
}

// A resolved alert that triggers again holds for the whole hold time anew.
func TestEngineRepeatedPendingHoldsAgain(t *testing.T) {
	eng, store := newTestEngine(t)
	rule := makeTestRule(t, store, "error_rate > 0.1", 60)
	env := Env{Service: "svc-a", ErrorRate: new(0.5)}
	start := time.Now().Add(-time.Hour)
	at := func(s int) time.Time { return start.Add(time.Duration(s) * time.Second) }
	eng.transition(rule, true, env, at(0), *env.ErrorRate)
	eng.transition(rule, true, env, at(60), *env.ErrorRate)
	eng.transition(rule, false, env, at(90), *env.ErrorRate)
	eng.transition(rule, true, env, at(900), *env.ErrorRate)
	eng.transition(rule, true, env, at(930), *env.ErrorRate)
	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("GetAlert: %v", err)
	}
	if a.State != "pending" {
		t.Fatalf("state 30 s into a new hold = %q, want pending", a.State)
	}
	eng.transition(rule, true, env, at(960), *env.ErrorRate)
	if a, _ = store.GetAlert(rule.ID, "", "svc-a"); a.State != "firing" {
		t.Fatalf("state when the new hold ends = %q, want firing", a.State)
	}
}

// Disabling a rule resolves its firing alerts, keeps them in history, sends
// the resolve notification, and drops pending ones.
func TestEngineDisableRuleResolvesFiringAlerts(t *testing.T) {
	events := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Event string `json:"event"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		events <- body.Event
	}))
	defer srv.Close()
	eng, store := newTestEngine(t)
	rule, err := store.CreateRule(Rule{Name: "errors", Enabled: true, Expression: "error_rate > 0.1", WebhookURL: srv.URL, NotifyOnResolve: true})
	if err != nil {
		t.Fatal(err)
	}
	env := Env{Service: "svc-a", ErrorRate: new(0.5)}
	eng.transition(rule, true, env, time.Now(), *env.ErrorRate)
	if got := <-events; got != "firing" {
		t.Fatalf("first event = %q, want firing", got)
	}
	pending := rule
	pending.ForSeconds = 60
	eng.transition(pending, true, Env{Service: "svc-b"}, time.Now(), 0)

	rule.Enabled = false
	if _, err := eng.ReplaceRule(rule); err != nil {
		t.Fatal(err)
	}

	a, err := store.GetAlert(rule.ID, "", "svc-a")
	if err != nil {
		t.Fatalf("firing alert was deleted: %v", err)
	}
	if a.State != "resolved" || a.ResolvedAt == "" || a.FiredAt == "" {
		t.Fatalf("alert = %+v, want resolved with fired_at and resolved_at", a)
	}
	select {
	case got := <-events:
		if got != "resolved" {
			t.Fatalf("event = %q, want resolved", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no resolve notification")
	}
	if _, err := store.GetAlert(rule.ID, "", "svc-b"); err == nil {
		t.Fatal("pending alert of a disabled rule was kept")
	}
	eng.mu.RLock()
	_, compiled := eng.programs[rule.ID]
	eng.mu.RUnlock()
	if compiled {
		t.Fatal("disabled rule is still evaluated")
	}
}

func TestAdministrativeResolveUsesNumericTemplateValues(t *testing.T) {
	payloads := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload string
		_ = json.NewDecoder(r.Body).Decode(&payload)
		payloads <- payload
	}))
	defer srv.Close()
	eng, store := newTestEngine(t)
	rule, err := store.CreateRule(Rule{
		Name: "errors", Namespace: "shop", Service: "worker", Enabled: true,
		Expression: "error_rate > 0.1", NotifyOnResolve: true, WebhookURL: srv.URL,
		WebhookTemplate: `"{{.Event}}:{{if gt .Env.ErrorRate 0.1}}high{{else}}low{{end}}"`,
	})
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now().Format(time.RFC3339)
	if _, err := store.UpsertAlert(Alert{
		RuleID: rule.ID, Namespace: rule.Namespace, Service: rule.Service, State: "firing",
		FiredAt: started, CreatedAt: started, Value: 0.5,
	}); err != nil {
		t.Fatal(err)
	}
	rule.Enabled = false
	if _, err := eng.ReplaceRule(rule); err != nil {
		t.Fatal(err)
	}
	select {
	case payload := <-payloads:
		if payload != "resolved:low" {
			t.Fatalf("payload = %q, want resolved:low", payload)
		}
	case <-time.After(5 * time.Second):
		a, _ := store.GetAlert(rule.ID, rule.Namespace, rule.Service)
		t.Fatalf("resolve webhook was not sent, delivery status = %q", a.LastDeliveryStatus)
	}
}

// A rule disabled after a tick listed it as enabled is not evaluated by that
// tick: recompiling it there left a firing alert for a disabled rule.
func TestEngineDisableDuringTickLeavesNoAlert(t *testing.T) {
	eng, store := newTestEngine(t)
	rule := makeTestRule(t, store, "error_rate > 0.1", 0)
	eng.envOverride = map[serviceTarget]Env{{"", "svc-a"}: {Service: "svc-a", ErrorRate: new(0.5)}}
	eng.afterList = func() {
		disabled := rule
		disabled.Enabled = false
		if _, err := eng.ReplaceRule(disabled); err != nil {
			t.Fatal(err)
		}
	}
	eng.evaluateOnce(t.Context())
	if a, err := store.GetAlert(rule.ID, "", "svc-a"); err == nil {
		t.Fatalf("disabled rule left alert %+v", a)
	}
	// Enabling it again evaluates it.
	eng.afterList = nil
	if _, err := eng.ReplaceRule(rule); err != nil {
		t.Fatal(err)
	}
	eng.evaluateOnce(t.Context())
	if a, err := store.GetAlert(rule.ID, "", "svc-a"); err != nil || a.State != "firing" {
		t.Fatalf("re-enabled rule: %+v, %v", a, err)
	}
}

func TestExplicitSilentServiceSkipsEvaluation(t *testing.T) {
	eng, store := newTestEngine(t)
	rule, err := store.CreateRule(Rule{Name: "Silent", Enabled: true, Namespace: " acme ", Service: "api", Expression: `namespace == "acme" && service == "api" && throughput == 0`})
	if err != nil {
		t.Fatal(err)
	}
	results, err := eng.Test(t.Context(), rule)
	if err != nil || len(results) != 1 || !results[0].NoData || results[0].Triggered || results[0].Namespace != "acme" || results[0].Service != "api" || results[0].Env != nil {
		t.Fatalf("dry run=%+v err=%v", results, err)
	}
	eng.evaluateOnce(t.Context())
	if _, err := store.GetAlert(rule.ID, "acme", "api"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("silent episode error=%v, want not found", err)
	}
}

func TestMissingServedSpansResetPendingHold(t *testing.T) {
	eng, store := newTestEngine(t)
	rule := makeTestRule(t, store, "error_rate > 0.1", 60)
	_, programs, err := eng.tickRules()
	if err != nil {
		t.Fatal(err)
	}
	target := serviceTarget{"acme", "svc-a"}
	at := time.Now()
	tick := func(offset time.Duration, services map[serviceTarget]Env) {
		eng.evaluateRule(rule, programs[rule.ID], &evaluationEnvs{services: services}, at.Add(offset))
	}
	failing := map[serviceTarget]Env{target: {ErrorRate: new(0.5)}}
	tick(0, failing)
	tick(30*time.Second, nil)
	tick(2*time.Minute, failing)
	a, err := store.GetAlert(rule.ID, target.namespace, target.service)
	if err != nil || a.State != "pending" {
		t.Fatalf("alert after traffic returns = %+v, %v; want a new pending hold", a, err)
	}
	tick(3*time.Minute, failing)
	a, err = store.GetAlert(rule.ID, target.namespace, target.service)
	if err != nil || a.State != "firing" {
		t.Fatalf("alert after a full hold = %+v, %v; want firing", a, err)
	}
}

func TestWildcardEpisodesWaitForServedDataBeforeResolving(t *testing.T) {
	for _, scope := range []struct {
		namespace, service string
		want               int
	}{
		{" * ", "*", 2}, {"", "api", 2}, {"acme", "*", 1},
	} {
		t.Run(scope.namespace+"/"+scope.service, func(t *testing.T) {
			eng, store := newTestEngine(t)
			rule, err := store.CreateRule(Rule{Name: "Busy", Enabled: true, Namespace: scope.namespace, Service: scope.service, Expression: "throughput > 0", ForSeconds: 60})
			if err != nil {
				t.Fatal(err)
			}
			if scope.namespace == " * " && rule.Namespace != "" {
				t.Fatalf("wildcard stored as %q", rule.Namespace)
			}
			envs := map[serviceTarget]Env{{"acme", "api"}: {ErrorRate: new(0.0), Throughput: 1}, {"globex", "api"}: {ErrorRate: new(0.0), Throughput: 3}}
			_, programs, err := eng.tickRules()
			if err != nil {
				t.Fatal(err)
			}
			at := time.Now()
			tick := func(offset time.Duration) {
				eng.evaluateRule(rule, programs[rule.ID], &evaluationEnvs{services: envs}, at.Add(offset))
			}
			check := func(state string, want int) {
				t.Helper()
				alerts, err := store.ListAlerts(state, "", "", rule.ID)
				if err != nil || len(alerts) != want {
					t.Fatalf("%s episodes=%+v err=%v", state, alerts, err)
				}
			}
			tick(0)
			check("pending", scope.want)
			tick(time.Minute)
			check("firing", scope.want)
			delete(envs, serviceTarget{"acme", "api"})
			tick(2 * time.Minute)
			check("resolved", 0)
			check("firing", scope.want)
			envs[serviceTarget{"acme", "api"}] = Env{ErrorRate: new(0.0)}
			tick(3 * time.Minute)
			check("resolved", 1)
			check("firing", scope.want-1)
			a, err := store.GetAlert(rule.ID, "acme", "api")
			if err != nil || a.State != "resolved" {
				t.Fatalf("silent episode=%+v err=%v", a, err)
			}
		})
	}
}

func TestNarrowingRuleDuringEvaluationRetiresOnlyExcludedTargets(t *testing.T) {
	eng, store := newTestEngine(t)
	rule, err := store.CreateRule(Rule{Name: "Busy", Enabled: true, Expression: "true"})
	if err != nil {
		t.Fatal(err)
	}
	eng.envOverride = map[serviceTarget]Env{{"acme", "api"}: {ErrorRate: new(0.0)}, {"globex", "api"}: {ErrorRate: new(0.0)}}
	eng.evaluateOnce(t.Context())
	if _, err := store.UpsertAlert(Alert{RuleID: rule.ID, Namespace: "acme", Service: "worker", State: "pending", CreatedAt: formatStoredTime(time.Now())}); err != nil {
		t.Fatal(err)
	}
	eng.afterList = func() {
		rule.Namespace = " acme "
		rule.Service = "api"
		if _, err := eng.ReplaceRule(rule); err != nil {
			t.Fatal(err)
		}
	}
	eng.evaluateOnce(t.Context())
	alerts, err := store.ListAlerts("", "", "", rule.ID)
	if err != nil || len(alerts) != 2 {
		t.Fatalf("episodes=%+v err=%v", alerts, err)
	}
	for _, a := range alerts {
		if a.Namespace == "acme" && a.State != "firing" || a.Namespace == "globex" && a.State != "resolved" {
			t.Fatalf("episode=%+v", a)
		}
	}
}
