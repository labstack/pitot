package query

import (
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/alert"
	"github.com/labstack/pitot/internal/intelligence"
	"github.com/labstack/pitot/internal/observability"
	"github.com/labstack/pitot/internal/rollupsql"
	"github.com/labstack/pitot/internal/telemetry"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
)

func TestServiceWindowAgreesAcrossOverviewAlertsDetectorAndDashboards(t *testing.T) {
	d, repo := newTestEngine(t)
	end := time.Now().UTC().Truncate(time.Minute)
	start := end.Add(-6 * time.Minute)
	var spans []telemetry.Span
	add := func(service, kind string, minute, total, errors int, ms float64) {
		for i := range total {
			at := start.Add(time.Duration(minute)*time.Minute + time.Duration(i)*time.Millisecond)
			id := fmt.Sprint(len(spans))
			status := "STATUS_CODE_OK"
			if i < errors {
				status = "STATUS_CODE_ERROR"
			}
			spans = append(spans, telemetry.Span{Namespace: "ns", ServiceName: service, Kind: kind, TraceID: id, SpanID: id, StatusCode: status,
				StartUnixNanos: at.UnixNano(), EndUnixNanos: at.Add(time.Duration(ms) * time.Millisecond).UnixNano(), DurationMS: ms})
		}
	}
	for _, svc := range []string{"api", "load"} {
		kind := "SPAN_KIND_SERVER"
		if svc == "load" {
			kind = "SPAN_KIND_CLIENT"
		}
		add(svc, kind, -3, 100, 10, 8)
		add(svc, kind, 0, 90, 20, 100)
		add(svc, kind, 5, 10, 0, 300)
	}
	// Client and producer spans add to raw span volume only.
	add("api", "SPAN_KIND_CLIENT", 2, 100, 50, 600000)
	add("load", "SPAN_KIND_PRODUCER", 3, 100, 50, 320)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "agreement", Spans: spans}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshDashboardRollups(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE rollup_state SET last_ingested_unix_nano=? WHERE cache_key='service_rollup_v3'`, end.UnixNano()); err != nil {
		t.Fatal(err)
	}
	overview, err := observability.New(d, d, 30).Overview(t.Context(), observability.Scope{Start: start, End: end}, 100)
	if err != nil || len(overview.Services) != 2 {
		t.Fatalf("overview: %+v %v", overview, err)
	}
	envs, err := alert.NewEngine(nil, d, nil, time.Minute, 7).Test(t.Context(), alert.Rule{Expression: "true"})
	if err != nil || len(envs) != 1 || envs[0].Service != "api" || envs[0].Env == nil {
		t.Fatalf("alert results: %+v %v", envs, err)
	}
	cfg := intelligence.DefaultDetectorConfig()
	cfg.LookbackWindow = end.Sub(start)
	snap, err := intelligence.NewDetector(d, cfg).GenerateSnapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, svc := range overview.Services {
		t.Run(svc.Service, func(t *testing.T) {
			if svc.Service == "load" {
				if svc.Spans != 200 || svc.Requests != 0 || svc.ErrorRate != nil || svc.P95MS != nil || svc.Health != observability.HealthUnknown {
					t.Fatalf("outbound-only load generator: %+v", svc)
				}
				for _, finding := range snap.Anomalies {
					if finding.ServiceName == svc.Service && (finding.Type == intelligence.AnomalyErrorRateChange || finding.Type == intelligence.AnomalyLatencyDegradation) {
						t.Fatalf("outbound-only request finding: %+v", finding)
					}
				}
				return
			}
			if svc.Spans != 200 || svc.Requests != 100 || svc.ErrorRate == nil || *svc.ErrorRate != .2 || svc.P95MS == nil {
				t.Fatalf("request metrics: %+v", svc)
			}
			env := envs[0].Env
			if env.P50 == nil || *env.P50 != svc.P50MS || env.P95 == nil || *env.P95 != *svc.P95MS ||
				env.ErrorRate == nil || *env.ErrorRate != *svc.ErrorRate || env.Throughput != 200 {
				t.Fatalf("alert %+v differs from overview %+v", env, svc)
			}
			// The preceding window contains one 8ms population, with 10 errors in 100 spans.
			var previous float64
			if err := d.QueryRowScan(t.Context(), []any{&previous}, "SELECT "+rollupQuantileSQL(.95)+" FROM span_rollup WHERE service=? AND bucket<?", svc.Service, start); err != nil {
				t.Fatal(err)
			}
			if env.P95Delta == nil || math.Abs(*env.P95Delta-(*svc.P95MS-previous)/previous*100) > 1e-10 ||
				env.ErrorRateDelta == nil || math.Abs(*env.ErrorRateDelta-100) > 1e-10 || env.ThroughputDelta != 100 {
				t.Fatalf("previous window: %+v", env)
			}
			findings := map[intelligence.AnomalyType]float64{}
			for _, a := range snap.Anomalies {
				if a.ServiceName == svc.Service {
					findings[a.Type] = a.Current
				}
			}
			if findings[intelligence.AnomalyLatencyDegradation] != *svc.P95MS || findings[intelligence.AnomalyErrorRateChange] != *svc.ErrorRate*100 {
				t.Fatalf("detector: %v, overview: %+v", findings, svc)
			}

			panel := Panel{Viz: "table", Query: &Spec{From: "spans", By: []string{"service"}}}
			filter, err := checkFilter(t.Context(), d, signals["spans"], nil, rollupsql.Served)
			if err != nil {
				t.Fatal(err)
			}
			dashboard := func(t *testing.T, scope Scope, filters []Filter, measures []string, values ...any) {
				t.Helper()
				compiled, err := compileQuery(&panel, measuresOf(t, "spans", measures...), filters, scope)
				if err != nil {
					t.Fatal(err)
				}
				var service string
				if err := d.QueryRowScan(t.Context(), append([]any{&service}, values...), "SELECT * FROM ("+compiled.SQL+") WHERE service=?", append(compiled.Args, svc.Service)...); err != nil {
					t.Fatal(err)
				}
			}
			for _, offset := range []time.Duration{0, 30 * time.Second} {
				t.Run(offset.String(), func(t *testing.T) {
					scope := Scope{Start: start.Add(offset), End: end}
					window, err := observability.New(d, d, 30).Overview(t.Context(), observability.Scope{
						Start: scope.Start, End: scope.End, Service: svc.Service,
					}, 100)
					if err != nil || len(window.Services) != 1 {
						t.Fatalf("overview: %+v %v", window, err)
					}
					health := window.Services[0]
					var p50, p95, rate, requests float64
					dashboard(t, scope, []Filter{filter}, []string{"p50(duration_ms)", "p95(duration_ms)", "count()"}, &p50, &p95, &requests)
					dashboard(t, scope, nil, []string{"error_rate()"}, &rate)
					if health.P95MS == nil || p50 != health.P50MS || p95 != *health.P95MS ||
						rate != window.ErrorRate*100 || requests != float64(health.Requests) {
						t.Errorf("dashboard p50/p95/error rate/requests = %g/%g/%g/%g, overview = %+v", p50, p95, rate, requests, health)
					}
				})
			}
			var p50, p95 float64
			if err := d.QueryRowScan(t.Context(), []any{&p50, &p95}, "SELECT "+rollupQuantileSQL(.5)+","+rollupQuantileSQL(.95)+" FROM span_rollup WHERE service=? AND bucket>=? AND bucket<?"+" AND "+rollupsql.Served, svc.Service, start, end); err != nil {
				t.Fatal(err)
			}
			if p50 != svc.P50MS || p95 != *svc.P95MS {
				t.Fatalf("scalar quantiles %g/%g, overview %+v", p50, p95, svc)
			}
			// Compare the same raw population to both exact ranks and the retired t-digest.
			var exact50, exact95, digest50, digest95 float64
			if err := d.DB.QueryRow(`SELECT quantile_disc(duration_ms,.5),quantile_disc(duration_ms,.95),
    approx_quantile(duration_ms,.5),approx_quantile(duration_ms,.95) FROM spans
    WHERE service=$1 AND start_time >= $2::TIMESTAMP_NS::TIMESTAMPTZ_NS AND start_time < $3::TIMESTAMP_NS::TIMESTAMPTZ_NS
    AND kind='SPAN_KIND_SERVER'`, svc.Service, start, end).Scan(&exact50, &exact95, &digest50, &digest95); err != nil {
				t.Fatal(err)
			}
			t.Logf("window p50/p95 (ms): merged %.3f/%.3f, exact %.3f/%.3f, t-digest %.3f/%.3f; error fraction %.3f",
				p50, p95, exact50, exact95, digest50, digest95, *svc.ErrorRate)
			for _, p := range [][2]float64{{p50, exact50}, {p95, exact95}, {p50, digest50}, {p95, digest95}} {
				if math.Abs(p[0]/p[1]-1) > math.Exp2(1.0/8)-1 {
					t.Fatalf("estimate %g, raw reference %g", p[0], p[1])
				}
			}
		})
	}
}
