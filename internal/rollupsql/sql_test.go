package rollupsql_test

import (
	"database/sql"
	"testing"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
	"github.com/labstack/pitot/internal/rollupsql"
)

func TestRequestErrorRateIgnoresClientSpans(t *testing.T) {
	db, at := spanFixture(t)
	querytest.SeedSpanRollup(t, db, at, "monk", "server", "SPAN_KIND_SERVER", 100, 10, 20)
	querytest.SeedSpanRollup(t, db, at, "monk", "server", "SPAN_KIND_CLIENT", 100, 100, 200)
	var errors, requests int64
	var rate float64
	if err := db.QueryRow("SELECT error_spans, served_spans, error_rate FROM ("+
		rollupsql.NamespaceServiceWindow("true", "")+")").Scan(&errors, &requests, &rate); err != nil {
		t.Fatal(err)
	}
	if errors != 10 || requests != 100 || rate != .1 {
		t.Fatalf("errors=%d requests=%d error_rate=%g; want 10, 100, 0.1", errors, requests, rate)
	}
}

func TestRequestErrorRateNullWithoutServedSpans(t *testing.T) {
	db, at := spanFixture(t)
	querytest.SeedSpanRollup(t, db, at, "monk", "client", "SPAN_KIND_CLIENT", 10, 10, 20)
	var rate sql.NullFloat64
	var p95 float64
	if err := db.QueryRow("SELECT error_rate, p95 FROM ("+
		rollupsql.NamespaceServiceWindow("true", "")+")").Scan(&rate, &p95); err != nil {
		t.Fatal(err)
	}
	if rate.Valid || p95 < 19 || p95 > 22 {
		t.Fatalf("error_rate=%+v p95=%g; want null rate and client latency near 20 ms", rate, p95)
	}
}

func spanFixture(t *testing.T) (*sql.DB, time.Time) {
	t.Helper()
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := engine.CreateCacheTables(db); err != nil {
		t.Fatal(err)
	}
	querytest.CreateSummaryFixtures(t, db)
	return db, time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC)
}
