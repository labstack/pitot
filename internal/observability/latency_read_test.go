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

// A bucket holding nothing but calls the service was waiting on must not decide
// the window. Excluding those spans inside the bucket is not enough on its own:
// a minute in which a ten-minute subscription is the only span still has to
// report something, and that something would otherwise become the service's
// worst bucket and its health.
func TestOverviewPrefersBucketsWhereTheServiceServedSomething(t *testing.T) {
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatalf("open duckdb: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := engine.CreateCacheTables(db); err != nil {
		t.Fatal(err)
	}
	querytest.CreateSummaryFixtures(t, db)

	now := time.Now().UTC().Truncate(time.Minute)
	querytest.SeedSpanRollup(t, db, now.Add(-3*time.Minute), "", "reviews", "SPAN_KIND_CLIENT", 1, 0, 600000)
	querytest.SeedSpanRollup(t, db, now.Add(-time.Minute), "", "reviews", "SPAN_KIND_SERVER", 20, 0, 40)
	querytest.SeedSpanRollup(t, db, now.Add(-time.Minute), "", "generator", "SPAN_KIND_CLIENT", 5, 0, 250)

	svc := New(SQLDB(db), newTestRepository(t).Parquet, 30)
	result, err := svc.Overview(context.Background(), Scope{Start: now.Add(-time.Hour), End: now.Add(time.Minute)}, 50)
	if err != nil {
		t.Fatalf("Overview: %v", err)
	}
	got := map[string]ServiceHealth{}
	for _, service := range result.Services {
		got[service.Service] = service
	}
	if p95 := got["reviews"].P95MS; p95 > 100 {
		t.Fatalf("reviews p95 = %.0fms, want the minute it served (40ms), not the subscription it was holding", p95)
	}
	if got["reviews"].Health != HealthHealthy {
		t.Fatalf("reviews health = %q, want healthy", got["reviews"].Health)
	}
	// A service that served nothing all window keeps the only number it has.
	if p95 := got["generator"].P95MS; p95 < 230 || p95 > 273 {
		t.Fatalf("generator p95 = %.0fms, want 250ms rather than a flat zero", p95)
	}
}
