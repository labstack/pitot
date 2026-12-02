package intelligence

import (
	"database/sql"
	"math"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/annotations"
	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
)

func TestServiceDetectorsWeightMinutesBySpanCount(t *testing.T) {
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := engine.CreateCacheTables(db); err != nil {
		t.Fatal(err)
	}
	querytest.CreateSummaryFixtures(t, db)
	start := time.Date(2026, 10, 1, 12, 15, 0, 0, time.UTC)
	end := start.Add(15 * time.Minute)
	for bucket := 0; bucket < 6; bucket++ {
		at := start.Add(time.Duration(bucket-3) * 5 * time.Minute)
		for _, v := range []struct {
			offset    int
			spans     int
			rate, p95 float64
		}{{0, 10, .9, 100}, {1, 90, .1, 10}} {
			querytest.SeedSpanRollup(t, db, at.Add(time.Duration(v.offset)*time.Minute), "prod", "api", "", v.spans, int(math.Round(float64(v.spans)*v.rate)), v.p95+float64(bucket))
		}
	}
	for _, test := range []struct {
		name, statement string
		want            float64
	}{
		{"errors", errorRateAnomalySQL(start.UnixNano(), end.UnixNano(), "AND namespace='prod'"), .18},
		{"latency", latencyAnomalySQL(start.UnixNano(), end.UnixNano(), "AND namespace='prod'"), (math.Exp2(53.0/8) + math.Exp2(54.0/8)) / 2},
		{"volume", volumeAnomalySQL(start.UnixNano(), end.UnixNano(), "AND namespace='prod'"), 100},
	} {
		var service string
		var current, baseline, z float64
		if err := db.QueryRow(test.statement).Scan(new(string), &service, &current, &baseline, &z); err != nil {
			t.Fatal(err)
		}
		if service != "api" || math.Abs(current-test.want) > 1e-9 {
			t.Fatalf("%s current=%g want=%g", test.name, current, test.want)
		}
		var count int
		rows, err := db.Query(test.statement)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			count++
		}
		rows.Close()
		if count != 1 {
			t.Fatalf("%s services=%d", test.name, count)
		}
	}
	rows, err := db.Query(errorRateAnomalySQL(start.UnixNano(), end.UnixNano(), "AND namespace='elsewhere'"))
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	if rows.Next() {
		t.Fatal("namespace scope leaked")
	}
}
func TestDetectorsStopBeforeTheServiceWatermarkMinute(t *testing.T) {
	e := newDetectorEngine(t)

	base := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	for i, rate := range []float64{0, .5, 1} {
		querytest.CommitSpans(t, e.repo, base.Add(time.Duration(i)*5*time.Minute), "prod", "api", "", 100, int(100*rate), 10)
	}
	e.completed = base.Add(10*time.Minute + 30*time.Second)
	cfg := DefaultDetectorConfig()
	cfg.LookbackWindow = 5 * time.Minute
	detector := NewDetector(e, cfg)
	snapshot, err := detector.GenerateSnapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	anomalies := snapshot.Anomalies
	if len(anomalies) != 1 || anomalies[0].Type != AnomalyErrorRateChange || anomalies[0].Current != 50 || anomalies[0].Baseline != 0 {
		t.Fatalf("incomplete minute or wrong baseline: %#v", anomalies)
	}
	e.completed = time.Time{}
	if result, err := detector.GenerateSnapshot(t.Context()); err != nil || len(result.Anomalies) != 0 {
		t.Fatalf("unbuilt rollup graded: %#v, %v", result, err)
	}
}

func TestDetectorPersistsEvaluatedWindowWhilePatternsRefresh(t *testing.T) {
	duck := newDetectorEngine(t)
	end := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Hour)
	start := end.Add(-15 * time.Minute)
	for i := -3; i < 3; i++ {
		rate := 0.0
		if i >= 0 {
			rate = .5
		}
		querytest.CommitSpans(t, duck.repo, start.Add(time.Duration(i)*5*time.Minute), "default", "api", "", 100, int(100*rate), 10)
	}
	duck.completed = end.Add(30 * time.Second)
	if _, err := duck.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	detector := NewDetector(duck, DefaultDetectorConfig())
	detector.runCheck(t.Context())
	previous := detector.LatestSnapshot()
	if previous == nil || len(previous.Anomalies) != 1 {
		t.Fatalf("snapshot: %+v", previous)
	}
	a := previous.Anomalies[0]
	if !a.WindowStart.Equal(start) || !a.WindowEnd.Equal(end) || !a.DetectedAt.After(end) {
		t.Fatalf("anomaly bounds: %+v", a)
	}
	batch := <-detector.annotationBatches
	if err := duck.RecordAnomalies(t.Context(), batch.findings, batch.at); err != nil {
		t.Fatal(err)
	}
	read := func() []annotations.Anomaly {
		t.Helper()
		result, err := annotations.New(duck).Read(t.Context(), annotations.Request{From: start.Add(-time.Minute), To: end.Add(time.Hour), Namespace: ""})
		if err != nil {
			t.Fatal(err)
		}
		return result.Anomalies
	}
	persisted := read()
	if len(persisted) != 1 || !persisted[0].From.Equal(start) || !persisted[0].To.Equal(end) {
		t.Fatalf("historical interval: %+v", persisted)
	}
	// A recheck would see different values; an unchanged completed minute must
	// retain the anomaly evaluation while rebuilding the live snapshot.
	if _, err := duck.DB.Exec(`UPDATE read_span_rollup SET status='STATUS_CODE_ERROR' WHERE bucket >= ?`, start); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		detector.runCheck(t.Context())
	}
	if latest := detector.LatestSnapshot(); latest == previous || latest.Anomalies[0] != a {
		t.Fatal("stalled watermark changed the anomaly evaluation")
	}
	refreshed := <-detector.annotationBatches
	if len(refreshed.findings) != 1 || !refreshed.findings[0].From.Equal(start) || !refreshed.findings[0].To.Equal(end) {
		t.Fatalf("live refresh changed persisted interval: %+v", refreshed)
	}
	after := read()
	if len(after) != 1 || !after[0].From.Equal(persisted[0].From) || !after[0].To.Equal(persisted[0].To) {
		t.Fatalf("stalled interval changed: %+v", after)
	}
	// Crossing only seconds in the same minute still skips anomaly evaluation.
	duck.completed = end.Add(59 * time.Second)
	detector.runCheck(t.Context())
	if detector.LatestSnapshot().Anomalies[0] != a {
		t.Fatal("incomplete minute triggered evaluation")
	}
	duck.completed = end.Add(time.Minute)
	detector.runCheck(t.Context())
	if detector.LatestSnapshot() == previous || len(detector.annotationBatches) != 1 {
		t.Fatal("advanced minute did not trigger evaluation")
	}
}

func TestAnomalyScoresUseTheBaselineOfTheAffectedNamespace(t *testing.T) {
	e := newDetectorEngine(t)
	end := time.Now().UTC().Truncate(time.Minute)
	start := end.Add(-15 * time.Minute)
	for i := -3; i < 3; i++ {
		at := start.Add(time.Duration(i) * 5 * time.Minute)
		errors, latency, count := 0, 10., 100
		if i >= 0 {
			errors, latency, count = 400, 100., 400
		}
		querytest.CommitSpans(t, e.repo, at, "acme", "api", "", count, errors, latency)
		querytest.CommitSpans(t, e.repo, at, "globex", "api", "", 10000, 0, 10)
	}
	d := NewDetector(e, DefaultDetectorConfig())
	found, err := d.detectAnomalies(t.Context(), start, end)
	if err != nil || len(found) != 3 {
		t.Fatalf("anomalies=%+v err=%v", found, err)
	}
	for _, a := range found {
		if a.Namespace != "acme" || a.ServiceName != "api" || a.ZScore < 3 {
			t.Fatalf("anomaly=%+v", a)
		}
	}
}
