package observability

import (
	"context"
	"database/sql"
	"encoding/json"
	"testing"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
	"github.com/labstack/pitot/internal/telemetry"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
)

func TestOverviewKeepsNamespacesApart(t *testing.T) {
	_, repo, svc := newCompletedReadTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	querytest.CommitSpans(t, repo, at, "monk", "server", "SPAN_KIND_SERVER", 100, 1, 20)
	querytest.CommitSpans(t, repo, at, "orbit", "server", "SPAN_KIND_SERVER", 100, 0, 20)
	querytest.CommitSpans(t, repo, at, "orbit", "server", "SPAN_KIND_CLIENT", 100, 100, 200)

	out, err := svc.Overview(t.Context(), Scope{Start: at, End: at.Add(time.Minute)}, 10)
	if err != nil {
		t.Fatal(err)
	}
	rows := overviewRequestRows(t, out.Services)
	if out.ServiceCount != 2 || out.TotalSpans != 300 || out.ErrorRate != .005 || len(rows) != 2 {
		t.Fatalf("overview=%+v; want two services, 300 spans and 0.005 request error rate", out)
	}
	for i, want := range []struct {
		namespace string
		rate      float64
	}{{"monk", .01}, {"orbit", 0}} {
		row := rows[i]
		if row.Namespace != want.namespace || row.Service != "server" || row.Requests != 100 || row.ErrorRate == nil || *row.ErrorRate != want.rate {
			t.Fatalf("unexpected row: %+v; want %s/server, 100 requests, rate %g", row, want.namespace, want.rate)
		}
	}
}

func TestClientOnlyServiceIsUnknown(t *testing.T) {
	_, repo, svc := newCompletedReadTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	querytest.CommitSpans(t, repo, at, "monk", "client", "SPAN_KIND_CLIENT", 10, 10, 200)
	out, err := svc.Overview(t.Context(), Scope{Start: at, End: at.Add(time.Minute)}, 10)
	if err != nil {
		t.Fatal(err)
	}
	rows := overviewRequestRows(t, out.Services)
	if len(rows) != 1 || rows[0].Requests != 0 || rows[0].Health != HealthUnknown || rows[0].ErrorRate != nil || rows[0].P95MS != nil || out.Health != HealthUnknown {
		t.Fatalf("client-only overview=%+v; want unknown health and null request error rate and p95", out)
	}
}

type requestRow struct {
	Namespace string   `json:"namespace"`
	Service   string   `json:"service"`
	Health    Health   `json:"health"`
	Requests  int64    `json:"requests"`
	ErrorRate *float64 `json:"error_rate"`
	P95MS     *float64 `json:"p95_ms"`
}

func overviewRequestRows(t *testing.T, services []ServiceHealth) []requestRow {
	t.Helper()
	data, err := json.Marshal(services)
	if err != nil {
		t.Fatal(err)
	}
	var rows []requestRow
	if err := json.Unmarshal(data, &rows); err != nil {
		t.Fatal(err)
	}
	return rows
}

func TestOverviewEmptyNamespaceIncludesAllNamespaces(t *testing.T) {
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatalf("open duckdb: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if err := engine.CreateCacheTables(db); err != nil {
		t.Fatal(err)
	}
	querytest.CreateSummaryFixtures(t, db)

	stamp := time.Date(2026, 8, 23, 20, 0, 0, 0, time.UTC)
	querytest.SeedSpanRollup(t, db, stamp, "prod", "checkout", "", 2, 0, 20)
	querytest.SeedSpanRollup(t, db, stamp, "staging", "catalog", "", 3, 0, 20)

	svc := New(SQLDB(db), newTestRepository(t).Parquet, 30)
	result, err := svc.Overview(context.Background(), Scope{Start: stamp.Add(-time.Minute), End: stamp.Add(time.Minute)}, 100)
	if err != nil {
		t.Fatalf("Overview: %v", err)
	}
	if result.ServiceCount != 2 || result.TotalSpans != 5 {
		t.Fatalf("overview = %#v, want both namespaces", result)
	}
}

func TestOverviewCountsDistinctMetricResourcesAcrossMinutes(t *testing.T) {
	_, repo, svc := newCompletedReadTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	batch := telemetrystore.Batch{ID: "resources"}
	for _, point := range []struct {
		ns, host string
		minute   int
	}{{"ns", "a", 0}, {"ns", "a", 1}, {"ns", "b", 1}, {"other", "d", 1}, {"ns", "e", 2}} {
		batch.Metrics = append(batch.Metrics, telemetry.Metric{Namespace: point.ns, ServiceName: "agent", Resource: map[string]any{"host.name": point.host}, TimeUnixNanos: at.Add(time.Duration(point.minute) * time.Minute).UnixNano()})
	}
	batch.Logs = []telemetry.Log{{Namespace: "ns", ServiceName: "agent", TimeUnixNanos: at.Add(time.Minute).UnixNano(), Resource: map[string]any{"host.name": "c"}}}
	if err := repo.Commit(t.Context(), batch); err != nil {
		t.Fatal(err)
	}
	o, err := svc.Overview(t.Context(), Scope{Start: at, End: at.Add(2 * time.Minute), Namespace: "ns"}, 10)
	if err != nil || len(o.Services) != 1 {
		t.Fatalf("overview=%+v err=%v", o, err)
	}
	s := o.Services[0]
	if s.Service != "agent" || s.MetricCount != 2 || s.Spans != 0 || s.P50MS != 0 || s.P95MS != nil || s.ErrorRate != nil {
		t.Fatalf("metric-only service: %+v", s)
	}
}

func TestOverviewIncludesLogOnlyService(t *testing.T) {
	_, repo, svc := newCompletedReadTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	batch := telemetrystore.Batch{ID: "logs"}
	for _, group := range []struct {
		ns, severity string
		n            int
	}{{"ns", "INFO", 4}, {"ns", "WARN", 2}, {"other", "INFO", 10}} {
		for range group.n {
			batch.Logs = append(batch.Logs, telemetry.Log{Namespace: group.ns, ServiceName: "collector", Severity: group.severity, TimeUnixNanos: at.UnixNano()})
		}
	}
	if err := repo.Commit(t.Context(), batch); err != nil {
		t.Fatal(err)
	}
	o, err := svc.Overview(t.Context(), Scope{Start: at, End: at.Add(time.Minute), Namespace: "ns"}, 10)
	if err != nil || len(o.Services) != 1 {
		t.Fatalf("overview=%+v err=%v", o, err)
	}
	s := o.Services[0]
	if s.Service != "collector" || s.LogCount != 6 || s.MetricCount != 0 || s.Spans != 0 || s.ErrorRate != nil || s.P50MS != 0 || s.P95MS != nil {
		t.Fatalf("log-only service: %+v", s)
	}
}
