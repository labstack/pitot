package engine

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

// A receiver point arriving days late should rebuild only the affected
// service-minutes even when their event-time hull contains dense history.
func TestLateReceiverMetricsKeepAggregationBounded(t *testing.T) {
	if !rollupMemoryProcess(t) {
		return
	}
	db := openTestDuck(t)
	if err := CreateTables(db); err != nil {
		t.Fatal(err)
	}
	if err := CreateViews(db); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	metricSchema, metricData := filepath.Join(dir, "metric_schema.parquet"), filepath.Join(dir, "metric_data.parquet")

	// A dense 20-day hull contains a metric for every service-minute. The
	// affected set is five recent service-minutes plus one 20-day-old bucket,
	// which is all the pass should aggregate.
	const minutes, services, oldMinute = 28800, 40, 0
	recent := minutes - 1
	affected := fmt.Sprintf(`SELECT 'ns' AS namespace,make_timestamp_ns(%d::BIGINT*60000000000)::TIMESTAMP_NS AS bucket,'svc-'||i::VARCHAR AS service FROM range(5) t(i)
    UNION ALL SELECT 'ns',make_timestamp_ns(%d::BIGINT*60000000000)::TIMESTAMP_NS,'svc-0'`, recent, oldMinute)

	for _, q := range []string{
		"CREATE TEMP TABLE empty_metrics AS SELECT * FROM metrics LIMIT 0",
		"SET memory_limit='2GB'", "SET threads=4",
		fmt.Sprintf(`CREATE VIEW metric_fixture AS SELECT 'ns' AS namespace,'svc-'||(i%%%d)::VARCHAR AS service,
    make_timestamp_ns((i//%d)::BIGINT*60000000000)::TIMESTAMPTZ_NS AS time,'system.cpu.time' AS name
    FROM range(%d) t(i)`, services, services, minutes*services),
		"COPY (SELECT * FROM metric_fixture WHERE false) TO " + sqlLiteral(metricSchema) + " (FORMAT PARQUET)",
		"COPY metric_fixture TO " + sqlLiteral(metricData) + " (FORMAT PARQUET)",
		"CREATE OR REPLACE VIEW metrics AS SELECT * FROM read_parquet([" + sqlLiteral(metricSchema) + "," + sqlLiteral(metricData) + "],union_by_name=false,hive_partitioning=false) UNION ALL BY NAME SELECT * FROM empty_metrics",
		"CREATE TEMP TABLE service_pass_affected AS SELECT *,'receiver' family FROM (" + affected + ")",
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}

	before := peakRSS(t)
	started := time.Now()
	if _, err := refreshFixtureDashboardRollups(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	growth := peakRSS(t) - before
	t.Logf("receiver rollup: %s, peak RSS growth %.1f MiB", time.Since(started), float64(growth)/(1<<20))
	if growth > 96<<20 {
		t.Errorf("receiver aggregates over %d service-minutes grew RSS by %d, want <=96 MiB; a late bucket must not force a full-hull aggregate", minutes*services, growth)
	}

	requireRowCount(t, db, "SELECT count(*) FROM receiver_rollup WHERE name=?", "system.cpu.time", 6)
}
