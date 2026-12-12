package alert

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"testing"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
)

func TestAlertEnvErrorRateUsesServedSpans(t *testing.T) {
	eng, _ := newTestEngine(t)
	seedAlertRequests(t, eng, 100, 10, 100)
	envs := eng.buildEnvs(t.Context())
	if envs == nil {
		t.Fatal("buildEnvs failed")
	}
	env := envs.services[serviceTarget{"monk", "server"}]
	if env.ErrorRate == nil || *env.ErrorRate != .10 || env.P95 == nil || *env.P95 < 19 || *env.P95 > 22 {
		t.Fatalf("env=%+v; want 0.10 request error rate and p95 near 20 ms", env)
	}
}

func TestAlertSkipsTargetsWithoutServedSpans(t *testing.T) {
	eng, store := newTestEngine(t)
	seedAlertRequests(t, eng, 0, 0, 100)
	rule, err := store.CreateRule(Rule{Name: "Errors", Enabled: true, Namespace: "monk", Service: "server", Expression: "error_rate >= 0"})
	if err != nil {
		t.Fatal(err)
	}
	eng.evaluateOnce(t.Context())
	firing, err := store.ListAlerts("firing", "", "", rule.ID)
	if err != nil || len(firing) != 0 {
		t.Fatalf("client-only service fired: %+v, %v", firing, err)
	}
	results, err := eng.Test(t.Context(), rule)
	if err != nil || len(results) != 1 || results[0].Triggered || !results[0].NoData || results[0].Env != nil {
		t.Fatalf("client-only rule test: %+v, %v", results, err)
	}
}

func TestAlertCallErrorRateForOutboundOnlyService(t *testing.T) {
	eng, store := newTestEngine(t)
	db, at := seedAlertRequests(t, eng, 0, 0, 40)
	querytest.SeedSpanRollup(t, db, at, "orbit", "server", "SPAN_KIND_SERVER", 500, 500, 20)
	querytest.SeedSpanRollup(t, db, at, "orbit", "server", "SPAN_KIND_PRODUCER", 100, 20, 20)
	querytest.SeedSpanRollup(t, db, at, "monk", "ingress", "SPAN_KIND_SERVER", 100, 100, 20)

	callRule, err := store.CreateRule(Rule{Name: "Call errors", Enabled: true, Service: "server", Expression: "call_error_rate > 0.1"})
	if err != nil {
		t.Fatal(err)
	}
	results, err := eng.Test(t.Context(), callRule)
	if err != nil || len(results) != 2 || !results[0].Triggered || !results[1].Triggered {
		t.Fatalf("outbound rule test: %+v, %v", results, err)
	}
	data, err := json.Marshal(results[0].Env)
	if err != nil || !strings.Contains(string(data), `"call_error_rate":0.4`) || !strings.Contains(string(data), `"error_rate":null`) {
		t.Fatalf("outbound-only environment: %s, %v", data, err)
	}
	for _, tc := range []struct{ service, expression string }{
		{"server", "error_rate > 0.1"},
		{"server", "call_error_rate > 0.1 || error_rate > 0.1"},
		{"server", "call_error_rate > 0.1 || [1].exists(error_rate, .error_rate > 0.1)"},
		{"ingress", "error_rate > 0.1 || call_error_rate > 0.1"},
		{"server", "[1].exists(call_error_rate, call_error_rate > 0)"},
	} {
		rule, err := store.CreateRule(Rule{Name: tc.expression, Enabled: true, Namespace: "monk", Service: tc.service, Expression: tc.expression})
		if err != nil {
			t.Fatal(err)
		}
		results, err := eng.Test(t.Context(), rule)
		if err != nil || len(results) != 1 || !results[0].NoData || results[0].Triggered {
			t.Fatalf("%s/%s: %+v, %v", tc.service, tc.expression, results, err)
		}
	}
	servedRule := Rule{Namespace: "monk", Service: "ingress", Expression: "error_rate > 0.1 && [1].exists(call_error_rate, call_error_rate > 0)"}
	served, err := eng.Test(t.Context(), servedRule)
	if err != nil || len(served) != 1 || !served[0].Triggered || served[0].Env.CallErrorRate != nil {
		t.Fatalf("served-only rule with a macro-local variable: %+v, %v", served, err)
	}
	scopedCallRule := Rule{Namespace: "monk", Service: "server", Expression: "call_error_rate > 0.1 && [1].exists(error_rate, error_rate > 0)"}
	outbound, err := eng.Test(t.Context(), scopedCallRule)
	if err != nil || len(outbound) != 1 || !outbound[0].Triggered {
		t.Fatalf("outbound-only rule with a macro-local variable: %+v, %v", outbound, err)
	}
	eng.evaluateOnce(t.Context())
	firing, err := store.ListAlerts("firing", "", "", "")
	rates := map[string]float64{}
	for _, a := range firing {
		if a.RuleID != callRule.ID {
			t.Errorf("rule with missing inputs fired: %+v", a)
		}
		rates[a.Namespace] = a.Value
	}
	if err != nil || len(firing) != 2 || rates["monk"] != .40 || rates["orbit"] != .20 {
		t.Fatalf("call error alerts: %+v, %v", firing, err)
	}
}

func seedAlertRequests(t *testing.T, eng *Engine, requests, errors, clientErrors int) (*sql.DB, time.Time) {
	t.Helper()
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("SET TimeZone='UTC'"); err != nil {
		t.Fatal(err)
	}
	if err := engine.CreateCacheTables(db); err != nil {
		t.Fatal(err)
	}
	querytest.CreateSummaryFixtures(t, db)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Minute)
	if requests > 0 {
		querytest.SeedSpanRollup(t, db, at, "monk", "server", "SPAN_KIND_SERVER", requests, errors, 20)
	}
	querytest.SeedSpanRollup(t, db, at, "monk", "server", "SPAN_KIND_CLIENT", 100, clientErrors, 200)
	if _, err := db.Exec(`INSERT INTO service_rollup VALUES ('monk',$1,'server',$2,$3,$4,0)`, at, requests+100, requests, errors+clientErrors); err != nil {
		t.Fatal(err)
	}
	eng.duck = &engine.Duck{DB: db}
	eng.envOverride = nil
	return db, at
}

// buildEnvs feeds CEL rules from a SQL aggregate over the service and span rollups. DuckDB
// widens SUM over integer columns to HUGEINT, which the driver scans as
// *big.Int, so the statement casts those sums to DOUBLE. Without that,
// throughput/log_count read 0 while the DOUBLE fields (error_rate, p50, p95,
// deltas) stay populated. Seen live 2026-07-03: Throughput=0 with ThroughputDelta=7.65
// for a service pushing ~600 spans/min, making throughput rules unusable.
func TestAlertRulesMeasureOnlyTheirNamespaceInTheCurrentWindow(t *testing.T) {
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatalf("open duckdb: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("SET TimeZone='UTC'"); err != nil {
		t.Fatal(err)
	}

	if err := engine.CreateCacheTables(db); err != nil {
		t.Fatal(err)
	}
	querytest.CreateSummaryFixtures(t, db)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Minute)
	querytest.SeedSpanRollup(t, db, at, "acme", "api", "", 100, 90, 20)
	querytest.SeedSpanRollup(t, db, at.Add(-time.Minute), "globex", "api", "", 1000, 0, 200)
	querytest.SeedSpanRollup(t, db, at.Add(-8*time.Minute), "acme", "api", "", 50, 0, 20)
	querytest.SeedSpanRollup(t, db, at.Add(4*time.Minute), "acme", "api", "", 999, 0, 100)
	querytest.SeedSpanRollup(t, db, at.AddDate(10, 0, 0), "acme", "future-only", "", 1, 0, 20)
	querytest.SeedSpanRollup(t, db, at.Add(-5*time.Minute), "acme", "stale", "", 1, 0, 20)
	if _, err := db.Exec(`INSERT INTO log_rollup VALUES ('acme',$1,'api','INFO',10),('acme',$1,'log-only','INFO',3)`, at); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO service_rollup VALUES
 ('acme',$1,'api',100,100,90,10),('globex',$1 - INTERVAL '1 minute','api',1000,1000,0,77),
 ('acme',$1 + INTERVAL '4 minutes','api',999,999,0,0),('acme',$1 + INTERVAL '10 years','future-only',1,1,0,0),
 ('acme',$1,'log-only',0,0,0,3),('acme',$1 + INTERVAL '1 minute','metric-only',0,0,0,0),
 ('acme',$1 - INTERVAL '5 minutes','stale',1,1,0,0),('acme',$1 - INTERVAL '8 minutes','api',50,50,0,0)`, at); err != nil {
		t.Fatal(err)
	}

	eng, store := newTestEngine(t)
	eng.duck = &engine.Duck{DB: db}
	envs := eng.buildEnvs(context.Background()).services
	env, ok := envs[serviceTarget{"acme", "api"}]
	if !ok {
		t.Fatalf("buildEnvs returned no env for api: %#v", envs)
	}

	if _, ok := envs[serviceTarget{"acme", "future-only"}]; ok {
		t.Error("future-only service appeared in alert environment")
	}
	if _, ok := envs[serviceTarget{"acme", "log-only"}]; ok {
		t.Fatal("log-only service appeared in alert environment")
	}
	if _, ok := envs[serviceTarget{"acme", "metric-only"}]; ok {
		t.Fatal("metric-only service appeared in alert environment")
	}
	if env.ThroughputDelta != 100 {
		t.Errorf("ThroughputDelta = %v, want 100%% (50 to 100 spans)", env.ThroughputDelta)
	}
	if env.Throughput != 100 {
		t.Errorf("Throughput = %v, want 100 (sum(spans) is HUGEINT — lost in conversion?)", env.Throughput)
	}
	if env.LogCount != 10 {
		t.Errorf("LogCount = %v, want 10 (sum(log_count) is HUGEINT — lost in conversion?)", env.LogCount)
	}
	if env.P95 == nil || *env.P95 < 19 || *env.P95 > 22 {
		t.Errorf("P95 outside expected range: %+v", env)
	}
	// The clock advances even when a service stops publishing.
	if _, ok := envs[serviceTarget{"acme", "stale"}]; ok {
		t.Fatalf("stale service included: %+v", envs)
	}

	other := envs[serviceTarget{"globex", "api"}]
	if env.ErrorRate == nil || *env.ErrorRate != .9 || other.ErrorRate == nil || *other.ErrorRate != 0 ||
		other.Throughput != 1000 || other.LogCount != 77 || other.P95 == nil || *other.P95 < 180 {
		t.Fatalf("acme=%+v globex=%+v", env, other)
	}
	rule, err := store.CreateRule(Rule{Name: "Errors", Enabled: true, Namespace: " acme ", Service: "api", Expression: "error_rate > 0.8"})
	if err != nil {
		t.Fatal(err)
	}
	eng.evaluateOnce(t.Context())
	firing, err := store.ListAlerts("firing", "", "", rule.ID)
	if err != nil || len(firing) != 1 || firing[0].Namespace != "acme" || firing[0].Value != .9 {
		t.Fatalf("firing=%+v err=%v", firing, err)
	}

	// Leave only old telemetry in both rollups. Even with no newer traffic
	// anywhere, this pair's observation window must advance past its last sample.
	if _, err := db.Exec(`DELETE FROM span_rollup WHERE bucket >= ?`, at.Add(-5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM service_rollup WHERE bucket >= ?`, at.Add(-5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	rule.Expression = "throughput == 0"
	results, err := eng.Test(t.Context(), rule)
	if err != nil || len(results) != 1 || !results[0].NoData || results[0].Triggered {
		t.Fatalf("stale rollups: %+v, %v", results, err)
	}
}
