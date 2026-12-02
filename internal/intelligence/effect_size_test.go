package intelligence

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/engine"
	"github.com/labstack/pitot/internal/engine/querytest"
	"github.com/labstack/pitot/internal/queryrows"
)

func TestLatencyAnomaliesRequireStatisticalAndPracticalSignificance(t *testing.T) {
	db := effectSizeDB(t)
	start := time.Date(2026, 10, 1, 12, 15, 0, 0, time.UTC)
	end := start.Add(15 * time.Minute)
	tests := []struct {
		name                      string
		baseline, current, stddev float64
		want                      bool
	}{
		{"ad", 1.3, 1.4, .01, false},
		{"flagd", .3, .3001, .00001, false},
		{"email", 5.8, 5.8001, .00001, false},
		{"sub_millisecond_doubling", .3, .6, .001, false},
		{"real_regression", 20, 60, 1, true},
		{"flat_baseline_regression", 20, 60, 0, true},
		{"absolute_below", 10, 14, .01, false},
		{"absolute_above", 10, 16, .01, true},
		{"relative_below", 100, 120 - 1e-6, .01, false},
		{"relative_above", 100, 130, .01, true},
		{"noisy_baseline", 100, 125, 30, false},
		{"statistical_below", 20, 30 - 1e-6, 5, false},
		{"statistical_above", 20, 45, 5, true},
		{"improvement", 60, 20, 1, false},
	}
	for _, tt := range tests {
		for i := range 6 {
			p95 := tt.current
			if i < 3 {
				p95 = tt.baseline + float64(i-1)*tt.stddev
			}
			querytest.SeedSpanRollup(t, db, start.Add(time.Duration(i-3)*5*time.Minute), "default", tt.name, "", 100, 0, p95)
		}
	}
	d := newEffectSizeDetector(db, start, end)
	anomalies, err := d.detectLatencyAnomalies(t.Context(), start, end)
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assertEffectSizeFinding(t, d, anomalies, tt.name, AnomalyLatencyDegradation, tt.want, start, end)
		})
	}
}

func TestLatencyIncreaseIncludesExactDecisionBoundaries(t *testing.T) {
	for _, tc := range []struct {
		current, baseline, z float64
		want                 bool
	}{
		{15 - 1e-6, 10, 4, false}, {15, 10, 4, true}, {15 + 1e-6, 10, 4, true},
		{120 - 1e-6, 100, 4, false}, {120, 100, 4, true}, {120 + 1e-6, 100, 4, true},
		{30, 20, 2 - 1e-6, false}, {30, 20, 2, true},
	} {
		if got := qualifiesLatencyIncrease(tc.current, tc.baseline, tc.z, 2); got != tc.want {
			t.Errorf("current=%g baseline=%g z=%g: got %t", tc.current, tc.baseline, tc.z, got)
		}
	}
}

func TestVolumeAnomaliesRequireStatisticalAndPracticalSignificance(t *testing.T) {
	db := effectSizeDB(t)
	start := time.Date(2026, 10, 1, 12, 15, 0, 0, time.UTC)
	end := start.Add(15 * time.Minute)
	tests := []struct {
		name                      string
		baseline, current, jitter int
		want                      bool
	}{
		{"payment", 250, 263, 1, false},
		{"ad", 730, 779, 1, false},
		{"currency", 1274, 935, 12, true},
		{"frontend_proxy", 32031, 21573, 481, true},
		{"silent", 100, 0, 1, true},
		{"flat_baseline_silent", 100, 0, 0, true},
		{"doubling", 100, 200, 1, true},
		{"flat_baseline_doubling", 100, 200, 0, true},
		{"thirty_percent_drop", 100, 70, 1, true},
		{"surge_below", 100000, 124999, 1, false},
		{"surge_at", 100000, 125000, 1, true},
		{"surge_above", 100000, 125001, 1, true},
		{"drop_below", 100000, 75001, 1, false},
		{"drop_at", 100000, 75000, 1, true},
		{"drop_above", 100000, 74999, 1, true},
		{"noisy_baseline", 100, 130, 30, false},
		{"statistical_below", 100, 149, 20, false},
		{"statistical_at", 100, 150, 20, true},
		{"steady", 100, 100, 0, false},
		{"no_baseline", 0, 100, 0, false},
	}
	for _, tt := range tests {
		for i := range 6 {
			count := tt.current
			if i < 3 {
				count = tt.baseline + (i-1)*tt.jitter
			}
			// Silence has no current rollup rows, rather than synthetic zeros.
			if count == 0 {
				continue
			}
			querytest.SeedSpanRollup(t, db, start.Add(time.Duration(i-3)*5*time.Minute), "default", tt.name, "", count, 0, 10)
		}
	}
	d := newEffectSizeDetector(db, start, end)
	anomalies, err := d.detectVolumeAnomalies(t.Context(), start, end)
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assertEffectSizeFinding(t, d, anomalies, tt.name, AnomalyVolumeChange, tt.want, start, end)
		})
	}
}

func TestAnomalyScatterFloorsRetainFlatAndSingleBucketBaselines(t *testing.T) {
	for _, kind := range []string{"latency", "volume"} {
		for _, scatter := range []int{0, 1, 2} {
			for _, buckets := range []int{1, 3} {
				t.Run(fmt.Sprintf("%s/scatter_%d/buckets_%d", kind, scatter, buckets), func(t *testing.T) {
					db := effectSizeDB(t)
					start := time.Date(2026, 10, 1, 12, 15, 0, 0, time.UTC)
					end := start.Add(15 * time.Minute)
					for i := range buckets {
						value := 100 + (i-buckets/2)*scatter
						spans, p95 := 100, 100
						if kind == "latency" {
							p95 = value
						} else {
							spans = value
						}
						querytest.SeedSpanRollup(t, db, start.Add(time.Duration(i-3)*5*time.Minute), "default", "api", "", spans, 0, float64(p95))
					}
					querytest.SeedSpanRollup(t, db, start, "default", "api", "", 150, 0, 150)
					statement := latencyAnomalySQL(start.UnixNano(), end.UnixNano(), "")
					if kind == "volume" {
						statement = volumeAnomalySQL(start.UnixNano(), end.UnixNano(), "")
					}
					var service string
					var current, baseline, z float64
					if err := db.QueryRow(statement).Scan(new(string), &service, &current, &baseline, &z); err != nil {
						t.Fatal(err)
					}
					denominator := 1.0
					if buckets == 3 {
						denominator = math.Max(float64(scatter), 1)
					}
					if kind == "latency" && buckets == 3 {
						// Each five-minute sample is a single populated bin.
						estimates := make([]float64, buckets)
						var mean float64
						for i := range estimates {
							k := math.Ceil(math.Log2(float64(100+(i-1)*scatter)) * 8)
							upper := math.Exp2(k / 8)
							lower := math.Exp2((k - 1) / 8)
							estimates[i] = lower + .95*(upper-lower)
							mean += estimates[i] / float64(buckets)
						}
						var variance float64
						for _, p := range estimates {
							variance += (p - mean) * (p - mean) / float64(buckets-1)
						}
						denominator = math.Max(1, math.Sqrt(variance))
					}
					if want := (current - baseline) / denominator; math.Abs(z-want) > 1e-9 {
						t.Fatalf("z=%g, want %g", z, want)
					}
				})
			}
		}
	}
}

// These fixtures seed logical summary tables directly. Check the detector's
// requested read window and execute its SQL against those tables.
type effectSizeEngine struct {
	*engine.Duck
	window queryrows.Window
}

func (e effectSizeEngine) QueryContext(ctx context.Context, statement string, args ...any) (queryrows.Rows, error) {
	if w, ok := queryrows.ReadWindow(ctx); !ok || w != e.window {
		return nil, fmt.Errorf("anomaly query window %v, want %v", w, e.window)
	}
	return e.DB.QueryContext(ctx, statement, args...)
}
func newEffectSizeDetector(db *sql.DB, start, end time.Time) *Detector {
	window := queryrows.Window{Start: start.Add(-end.Sub(start)), End: end}
	return NewDetector(effectSizeEngine{&engine.Duck{DB: db}, window}, DefaultDetectorConfig())
}

func effectSizeDB(t *testing.T) *sql.DB {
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
	return db
}

func assertEffectSizeFinding(t *testing.T, d *Detector, anomalies []Anomaly, service string, kind AnomalyType, want bool, start, end time.Time) {
	t.Helper()
	var found []Anomaly
	for _, a := range anomalies {
		if a.ServiceName == service {
			found = append(found, a)
		}
	}
	if !want {
		if len(found) != 0 {
			t.Fatalf("noise emitted findings: %+v", found)
		}
		if score := d.calculateHealthScore(found, nil); score != 100 {
			t.Fatalf("noise lowered health to %g", score)
		}
		if len(detectorAnnotations(Snapshot{Anomalies: found})) != 0 || len(d.generateInsights(found, nil)) != 0 {
			t.Fatal("noise emitted annotations or insights")
		}
		return
	}
	if len(found) != 1 || found[0].Type != kind || !found[0].WindowStart.Equal(start) || !found[0].WindowEnd.Equal(end) {
		t.Fatalf("expected one qualified finding in the evaluated window: %+v", found)
	}
	if score := d.calculateHealthScore(found, nil); score >= 100 {
		t.Fatalf("qualified finding did not lower health: %g", score)
	}
	annotations := detectorAnnotations(Snapshot{Anomalies: found})
	severity := "warn"
	if math.Abs(found[0].ZScore) >= 4 {
		severity = "bad"
	}
	if len(annotations) != 1 || annotations[0].Severity != severity {
		t.Fatalf("qualified finding severity: %+v", annotations)
	}
}

func TestLatencyScatterUsesWholeBaselinePopulation(t *testing.T) {
	db := effectSizeDB(t)
	start := time.Date(2026, 10, 1, 12, 15, 0, 0, time.UTC)
	end := start.Add(15 * time.Minute)
	for _, service := range []string{"api", "outbound"} {
		kind := "SPAN_KIND_SERVER"
		if service == "outbound" {
			kind = "SPAN_KIND_CLIENT"
		}
		querytest.SeedSpanRollup(t, db, start.Add(-15*time.Minute), "default", service, kind, 100, 0, 20)
		querytest.SeedSpanRollup(t, db, start.Add(-10*time.Minute), "default", service, "SPAN_KIND_CLIENT", 1, 0, 600000)
		querytest.SeedSpanRollup(t, db, start.Add(-5*time.Minute), "default", service, kind, 100, 0, 20)
		querytest.SeedSpanRollup(t, db, start, "default", service, kind, 100, 0, 60)
	}
	d := newEffectSizeDetector(db, start, end)
	rows, err := d.readWindowAnomalies(t.Context(), start, end, latencyAnomalySQL)
	if err != nil || len(rows) != 2 {
		t.Fatalf("rows=%+v err=%v", rows, err)
	}
	for _, row := range rows {
		if row.baseline < 19 || row.baseline > 22 || row.current < 55 || row.current > 65 {
			t.Fatalf("unexpected latency: %+v", row)
		}
		if row.service == "api" && math.Abs(row.zScore-(row.current-row.baseline)/minLatencyStddev) > 1e-9 {
			t.Fatalf("client-only minute contributed to serving baseline scatter: %+v", row)
		}
		if row.service == "outbound" && !(row.zScore > 0 && row.zScore < .001) {
			t.Fatalf("outbound-only baseline lost its slow sample: %+v", row)
		}
	}
}
