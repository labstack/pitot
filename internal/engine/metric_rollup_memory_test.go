package engine

import (
	"testing"
	"time"
)

func TestServiceCountsKeepMetricOnlyKeysWithoutScanningMetrics(t *testing.T) {
	db := openTestDuck(t)
	if err := CreateTables(db); err != nil {
		t.Fatal(err)
	}
	if err := CreateViews(db); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP VIEW metrics;
 CREATE TEMP TABLE service_pass_affected AS SELECT 'ns' namespace, TIMESTAMP '1970-01-01' bucket, 'metrics-only' service`); err != nil {
		t.Fatal(err)
	}
	lo := time.Unix(0, 0).UTC()
	if _, err := insertServiceRollup(t.Context(), db, lo, lo.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	requireRowCount(t, db, `SELECT count(*) FROM service_rollup WHERE service=? AND spans=0 AND served_spans=0 AND error_spans=0 AND log_count=0`, "metrics-only", 1)
}
