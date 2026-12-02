package observability

import (
	"context"
	"database/sql"
	"testing"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
	"github.com/labstack/pitot/internal/telemetry"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
)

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
	if s.Service != "agent" || s.MetricCount != 2 || s.Spans != 0 || s.P50MS != 0 || s.P95MS != 0 || s.ErrorRate != 0 {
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
	if s.Service != "collector" || s.LogCount != 6 || s.MetricCount != 0 || s.Spans != 0 || s.ErrorRate != 0 || s.P50MS != 0 || s.P95MS != 0 {
		t.Fatalf("log-only service: %+v", s)
	}
}
