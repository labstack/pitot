package observability

import (
	"context"
	"database/sql"
	"testing"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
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
	d, _, svc := newCompletedReadTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	if _, err := d.DB.Exec(`INSERT INTO resource_rollup (namespace,bucket,service,signal,resource) VALUES
 ('ns',$1,'agent','metrics',{'host.name':'a'}),('ns',$2,'agent','metrics',{'host.name':'a'}),
 ('ns',$2,'agent','metrics',{'host.name':'b'}),('ns',$2,'agent','logs',{'host.name':'c'}),
 ('other',$2,'agent','metrics',{'host.name':'d'}),('ns',$3,'agent','metrics',{'host.name':'e'})`, at, at.Add(time.Minute), at.Add(2*time.Minute)); err != nil {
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
	d, _, svc := newCompletedReadTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	if _, err := d.DB.Exec(`INSERT INTO log_rollup VALUES
      ('ns',$1,'collector','INFO',4),('ns',$1,'collector','WARN',2),('other',$1,'collector','INFO',10)`, at); err != nil {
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
