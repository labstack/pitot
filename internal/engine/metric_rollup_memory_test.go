package engine

import "testing"

func TestServiceCountsKeepMetricOnlyKeysWithoutScanningMetrics(t *testing.T) {
	db := openTestDuck(t)
	if err := CreateTables(db); err != nil {
		t.Fatal(err)
	}
	if err := CreateViews(db); err != nil {
		t.Fatal(err)
	}
	metrics := "SELECT 'b' batch_id,'ns' namespace,TIMESTAMP '1970-01-01' bucket,'metrics-only' service,'metrics' signal"
	requireRowCount(t, db, "SELECT count(*) FROM ("+servicePartial("", "", metrics)+") WHERE service=? AND spans=0 AND served_spans=0 AND error_spans=0 AND log_count=0", "metrics-only", 1)
}
