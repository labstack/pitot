package alert

import (
	"context"
	"database/sql"
	"testing"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
)

// buildEnvs feeds CEL rules from a SQL aggregate over the span and log rollups. DuckDB
// widens SUM over integer columns to HUGEINT, which the driver scans as
// *big.Int, so the statement casts those sums to DOUBLE. Without that,
// throughput/log_count read 0 while the DOUBLE fields (error_rate, p50, p95,
// deltas) stay populated. Seen live 2026-07-03: Throughput=0 with ThroughputDelta=7.65
// for a service pushing ~600 spans/min, making throughput rules unusable.
func TestBuildEnvsUsesLatestNonfutureBucketForTotalsAndDeltas(t *testing.T) {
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
	at := time.Now().UTC().Truncate(time.Minute)
	querytest.SeedSpanRollup(t, db, at, "prod", "svc-a", "", 100, 0, 20)
	querytest.SeedSpanRollup(t, db, at.Add(-time.Minute), "other", "svc-a", "", 100, 0, 20)
	querytest.SeedSpanRollup(t, db, at.Add(-8*time.Minute), "prod", "svc-a", "", 50, 0, 20)
	querytest.SeedSpanRollup(t, db, at.Add(4*time.Minute), "prod", "svc-a", "", 999, 0, 100)
	querytest.SeedSpanRollup(t, db, at.AddDate(10, 0, 0), "prod", "future-only", "", 1, 0, 20)
	if _, err := db.Exec(`INSERT INTO log_rollup VALUES ('prod',$1,'svc-a','INFO',10),('prod',$1,'log-only','INFO',3)`, at); err != nil {
		t.Fatal(err)
	}

	eng := NewEngine(nil, &engine.Duck{DB: db}, nil, time.Minute, 7)
	envs := eng.buildEnvs(context.Background())
	env, ok := envs["svc-a"]
	if !ok {
		t.Fatalf("buildEnvs returned no env for svc-a: %#v", envs)
	}

	if _, ok := envs["future-only"]; ok {
		t.Error("future-only service appeared in alert environment")
	}
	if logs := envs["log-only"]; logs.LogCount != 3 || logs.Throughput != 0 || logs.P95 != 0 {
		t.Fatalf("log-only: %+v", logs)
	}
	if env.ThroughputDelta != 300 {
		t.Errorf("ThroughputDelta = %v, want 300%% (50 to 200 spans)", env.ThroughputDelta)
	}
	if env.Throughput != 200 {
		t.Errorf("Throughput = %v, want 200 (sum(spans) is HUGEINT — lost in conversion?)", env.Throughput)
	}
	if env.LogCount != 10 {
		t.Errorf("LogCount = %v, want 10 (sum(log_count) is HUGEINT — lost in conversion?)", env.LogCount)
	}
	if env.P95 < 19 || env.P95 > 22 {
		t.Errorf("P95 = %v, want 20", env.P95)
	}
}
