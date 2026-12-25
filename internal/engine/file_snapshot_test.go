package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/config"
	"github.com/labstack/pitot/internal/engine/writegate"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/telemetry"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
)

func newBatchCacheTest(t *testing.T) (*Duck, *telemetrystore.Repository) {
	t.Helper()
	return newBatchCacheTestAt(t, filepath.Join(t.TempDir(), "données-🙂"))
}

func newBatchCacheTestAt(t *testing.T, dataDir string) (*Duck, *telemetrystore.Repository) {
	t.Helper()
	cfg := config.Config{DataDir: dataDir, DuckDBMemory: "256MB", DuckDBThreads: 2, DuckDBMaxConns: 2}
	repo, err := telemetrystore.Open(cfg.TelemetryDir())
	if err != nil {
		t.Fatal(err)
	}
	duck, err := NewDuck(t.Context(), cfg, repo)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = duck.Close(); _ = repo.Close() })
	return duck, repo
}
func TestSnapshotUsesActualEventBoundsAndPreservesParameters(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	for i := range 3 {
		event := at.Add(time.Duration(i-1) * time.Hour).UnixNano()
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprint("batch", i), Spans: []telemetry.Span{{TraceID: "trace", SpanID: fmt.Sprint(i), StartUnixNanos: event, EndUnixNanos: event + 1, IngestedAt: at.UnixNano()}}, Logs: []telemetry.Log{{TimeUnixNanos: event, IngestedAt: at.UnixNano()}}, Metrics: []telemetry.Metric{{TimeUnixNanos: event, IngestedAt: at.UnixNano()}}}); err != nil {
			t.Fatal(err)
		}
	}
	w := queryrows.Window{Start: at, End: at.Add(time.Minute)}
	ctx := queryrows.WithWindow(t.Context(), w)
	rows, err := d.QueryContext(ctx, `SELECT (SELECT count(*) FROM spans WHERE start_time>=?::TIMESTAMP_NS::TIMESTAMPTZ_NS AND start_time<?::TIMESTAMP_NS::TIMESTAMPTZ_NS), (SELECT count(*) FROM logs WHERE time>=?::TIMESTAMP_NS::TIMESTAMPTZ_NS AND time<?::TIMESTAMP_NS::TIMESTAMPTZ_NS), (SELECT count(*) FROM metrics WHERE time>=?::TIMESTAMP_NS::TIMESTAMPTZ_NS AND time<?::TIMESTAMP_NS::TIMESTAMPTZ_NS)`, w.Start, w.End, w.Start, w.End, w.Start, w.End)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var spans, logs, metrics int
	for rows.Next() {
		if err := rows.Scan(&spans, &logs, &metrics); err != nil {
			t.Fatal(err)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if spans != 1 || logs != 1 || metrics != 1 {
		t.Fatalf("counts=%d,%d,%d", spans, logs, metrics)
	}
	conn, err := d.DB.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	rewritten, err := d.bindSnapshot(t.Context(), conn, `SELECT * FROM telemetry.logs`, w)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rewritten, "batch0.batch") || strings.Contains(rewritten, "batch2.batch") || !strings.Contains(rewritten, "batch1.batch") {
		t.Fatal(rewritten)
	}
	rewritten, err = d.bindSnapshot(t.Context(), conn, `WITH logs AS (SELECT 7 AS value) SELECT value FROM logs`, w)
	if err != nil {
		t.Fatal(err)
	}
	var value int
	if err := conn.QueryRowContext(t.Context(), rewritten).Scan(&value); err != nil || value != 7 {
		t.Fatalf("CTE shadow: %d %v", value, err)
	}
	for _, statement := range []string{
		`SELECT count(telemetry.logs.namespace) FROM telemetry.logs`,
		`WITH x AS (SELECT count(*) AS n FROM logs) SELECT n FROM x`,
		`SELECT count(*) FROM logs WHERE '__pitot_snapshot_metrics'<>''`,
	} {
		if err := d.QueryRowScan(ctx, []any{&value}, statement); err != nil || value != 1 {
			t.Fatalf("snapshot SQL %s: %d %v", statement, value, err)
		}
	}

}

// A trusted SQL panel may window on a column other than a signal's
// footer-sorted event-time clock. Pruning raw files by the clock then drops
// rows the panel's own predicate keeps. When the windowed column is not the
// signal's clock, every captured file for that signal must bind.
func TestSQLPanelBindsAllFilesWhenWindowColumnIsNotTheFooterClock(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	// Spans are footer-sorted on start_time, but this panel windows on end_time.
	commit := func(id string, start, end time.Time) {
		t.Helper()
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: id, Spans: []telemetry.Span{{
			TraceID: "trace", SpanID: id, StartUnixNanos: start.UnixNano(), EndUnixNanos: end.UnixNano(), IngestedAt: at.UnixNano(),
		}}}); err != nil {
			t.Fatal(err)
		}
	}
	commit("before", at.Add(-time.Hour), at.Add(30*time.Second)) // starts before the window, ends inside it
	commit("inside", at, at.Add(time.Second))
	commit("after", at.Add(time.Hour), at.Add(time.Hour+time.Second))

	w := queryrows.Window{Start: at, End: at.Add(time.Minute)}
	ctx := queryrows.WithWindowColumns(queryrows.WithWindow(t.Context(), w), []string{"end_time"})
	var count int
	q := `SELECT count(*) FROM spans WHERE end_time>=?::TIMESTAMP_NS::TIMESTAMPTZ_NS AND end_time<?::TIMESTAMP_NS::TIMESTAMPTZ_NS`
	if err := d.QueryRowScan(ctx, []any{&count}, q, w.Start, w.End); err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("end_time window pruned by the start_time footer dropped rows: count=%d want 2", count)
	}
}

// The default dashboard windows spans on their clock (start_time). That common
// case must still prune to the overlapping files, with no file-selection
// regression from the non-clock fix above.
func TestSQLPanelPrunesFilesWhenWindowColumnIsTheFooterClock(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	for i := range 3 {
		start := at.Add(time.Duration(i-1) * time.Hour)
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprint("batch", i), Spans: []telemetry.Span{{
			TraceID: "trace", SpanID: fmt.Sprint(i), StartUnixNanos: start.UnixNano(), EndUnixNanos: start.UnixNano() + 1, IngestedAt: at.UnixNano(),
		}}}); err != nil {
			t.Fatal(err)
		}
	}
	w := queryrows.Window{Start: at, End: at.Add(time.Minute)}
	conn, err := d.DB.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx := queryrows.WithWindowColumns(t.Context(), []string{"start_time"})
	rewritten, err := d.bindSnapshot(ctx, conn, `SELECT * FROM spans`, w)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rewritten, "batch0.batch") || strings.Contains(rewritten, "batch2.batch") || !strings.Contains(rewritten, "batch1.batch") {
		t.Fatalf("clock window did not prune to the overlapping file: %s", rewritten)
	}
}

func TestCompletedBatchCachesIncludeLatePublicationAndPartialMinutes(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	commit := func(id string, seconds []int) {
		t.Helper()
		b := telemetrystore.Batch{ID: id}
		for i, second := range seconds {
			n := at.Add(time.Duration(second) * time.Second).UnixNano()
			b.Spans = append(b.Spans, telemetry.Span{Namespace: "prod", ServiceName: "api", TraceID: fmt.Sprint("trace", i), SpanID: fmt.Sprint(id, i), StartUnixNanos: n, EndUnixNanos: n + 1000000, DurationMS: 1, IngestedAt: at.UnixNano(), StatusCode: "STATUS_CODE_ERROR"})
			b.Logs = append(b.Logs, telemetry.Log{Namespace: "prod", ServiceName: "api", TimeUnixNanos: n, Severity: "Error", IngestedAt: at.UnixNano()})
		}
		if err := repo.Commit(t.Context(), b); err != nil {
			t.Fatal(err)
		}
	}
	commit("cached", []int{5, 30, 60, 90, 125})
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	commit("late", []int{35, 75, 130})
	w := queryrows.Window{Start: at.Add(20 * time.Second), End: at.Add(140 * time.Second), Namespace: "prod", Service: "api"}
	w.Kind = queryrows.TraceCandidateRead
	var count int
	q := `SELECT count(DISTINCT trace_id) FROM trace_exemplars`
	if err := d.QueryRowScan(queryrows.WithWindow(t.Context(), w), []any{&count}, q); err != nil || count != 5 {
		t.Fatalf("partial/late trace candidates=%d: %v", count, err)
	}

	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	// A transaction sees complete contribution sets and markers together.
	var markers, parts int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&markers); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_trace_exemplars`).Scan(&parts); err != nil {
		t.Fatal(err)
	}
	if markers != 2 || parts != 8 {
		t.Fatalf("markers=%d parts=%d", markers, parts)
	}
}
func TestUnknownEventStatisticsNeverExcludeFiles(t *testing.T) {
	b := telemetry.BatchMetadata{Spans: 1}
	w := queryrows.Window{Start: time.Unix(0, 1), End: time.Unix(0, 2)}
	if !overlapping(b, "spans", w) {
		t.Fatal("unknown bounds excluded")
	}
	b.SpanTime = telemetry.TimeRange{Known: true, MinNanos: -2, MaxNanos: 0}
	if overlapping(b, "spans", w) {
		t.Fatal("disjoint negative bounds included")
	}
}

func TestBatchCachesStayExactThroughCompactionAndRetention(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Hour)
	for i := range 8 {
		n := at.Add(time.Duration(i) * time.Second).UnixNano()
		if err := commitRestoredFixture(repo, t.Context(), telemetrystore.Batch{ID: fmt.Sprint("part", i), Spans: []telemetry.Span{{Namespace: "prod", ServiceName: "api", TraceID: "trace", SpanID: fmt.Sprint(i), StartUnixNanos: n, EndUnixNanos: n + 1, IngestedAt: at.UnixNano()}}, Logs: []telemetry.Log{{Namespace: "prod", TimeUnixNanos: n, IngestedAt: at.UnixNano()}}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	if count, err := repo.CompactParquet(t.Context(), d, 8); err != nil || count != 8 {
		t.Fatalf("compact %d: %v", count, err)
	}
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil || len(markers) != 9 {
		t.Fatalf("output was not derived from eight complete inputs: %v %v", markers, err)
	}
	check := func() {
		t.Helper()
		w := queryrows.Window{Start: at.Add(-time.Minute), End: at.Add(time.Minute)}
		var count int
		assertInventoryOracle(t, d, w, 2)
		w.Kind = queryrows.TraceCandidateRead
		w.Namespace = "prod"
		w.Service = "api"
		if err := d.QueryRowScan(queryrows.WithWindow(t.Context(), w), []any{&count}, `SELECT count(*) FROM trace_exemplars`); err != nil {
			t.Fatal(err)
		}
		// A replacement derived from complete inputs is immediately cached even
		// while the retired input markers remain: the covered minute holds the
		// trace's one best span and nothing reads the inputs or a raw tail.
		if count != 1 {
			t.Fatalf("candidate coverage=%d", count)
		}
	}
	check()
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	check()
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil {
		t.Fatal(err)
	}
	if len(markers) != 1 {
		t.Fatalf("obsolete markers survived: %#v", markers)
	}
	if count, err := repo.PruneParquet(t.Context(), d, at.Add(time.Second).UnixNano(), 8); err != nil || count != 1 {
		t.Fatalf("prune %d: %v", count, err)
	}
	w := queryrows.Window{Start: at.Add(-time.Minute), End: at.Add(time.Minute), Kind: queryrows.TraceCandidateRead, Namespace: "prod", Service: "api"}
	var count int
	if err := d.QueryRowScan(queryrows.WithWindow(t.Context(), w), []any{&count}, `SELECT count(*) FROM trace_exemplars`); err != nil || count != 0 {
		t.Fatalf("retired trace visible: %d: %v", count, err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_trace_exemplars`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("retired index retained: %d %v", count, err)
	}
}
func TestReadCacheCancellationLeavesNoMarkerOrPartialContributions(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "cancelled", Spans: []telemetry.Span{{TraceID: "trace", StartUnixNanos: 1, IngestedAt: 1}}}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := d.RefreshReadCaches(ctx); err == nil {
		t.Fatal("cancelled backfill succeeded")
	}
	for _, table := range []string{"read_batches", "read_resource_inventory", "read_trace_exemplars"} {
		var count int
		if err := d.DB.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatalf("%s partial rows=%d: %v", table, count, err)
		}
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestFailedBatchCacheTransactionPublishesNoContributions(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "atomic", Spans: []telemetry.Span{{TraceID: "trace", StartUnixNanos: 1, IngestedAt: 1}}, Logs: []telemetry.Log{{TimeUnixNanos: 1, IngestedAt: 1}}}); err != nil {
		t.Fatal(err)
	}
	// Fail after the span writes, before acknowledgement.
	if _, err := d.DB.Exec(`DROP TABLE read_trace_exemplars`); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err == nil {
		t.Fatal("broken cache schema accepted")
	}
	for _, table := range []string{"read_batches", "read_resource_inventory", "read_resource_seconds"} {
		var count int
		if err := d.DB.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatalf("%s partial rows=%d: %v", table, count, err)
		}
	}
	if err := CreateCacheTables(d.DB); err != nil {
		t.Fatal(err)
	}
	// The failed file backs off before its retry; skip the wait.
	if _, ok := d.cacheFailures["atomic"]; !ok {
		t.Fatal("failed file has no backoff")
	}
	d.cacheFailures = nil
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("retry markers=%d: %v", count, err)
	}
}

// A pass reports a backlog only while unmarked files remain beyond its
// budget; a pass that caught up lets the worker wait its idle cadence.
func TestReadCacheReportsBacklogOnlyBeyondBudget(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	for i := range readCacheBatchLimit + 1 {
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprintf("file-%03d", i), Logs: []telemetry.Log{{TimeUnixNanos: int64(i + 1), IngestedAt: int64(i + 1)}}}); err != nil {
			t.Fatal(err)
		}
	}
	for pass, want := range []bool{true, false, false} {
		if _, backlog, err := d.refreshReadCaches(t.Context()); err != nil || backlog != want {
			t.Fatalf("pass %d: backlog=%v want=%v err=%v", pass, backlog, want, err)
		}
	}
	var marked int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&marked); err != nil || marked != readCacheBatchLimit+1 {
		t.Fatalf("marked=%d err=%v", marked, err)
	}
}

func TestReadCacheWorkerAcknowledgesNewFilesWithoutRollupTick(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	release := d.writeGate.Lock(writegate.RollupService)
	defer release()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	versionDone := make(chan struct{})
	go func() { defer close(versionDone); _, _ = d.RefreshVersionRollup(ctx) }()
	go func() { defer close(done); d.runReadCacheLoop(ctx) }()
	t.Cleanup(func() { cancel(); <-done; <-versionDone })
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "new", Logs: []telemetry.Log{{TimeUnixNanos: 1, IngestedAt: 1}}}); err != nil {
		t.Fatal(err)
	}
	deadline := time.NewTimer(10 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-deadline.C:
			t.Fatal("new publication was not cached")
		case <-tick.C:
			var count int
			if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&count); err != nil {
				t.Fatal(err)
			}
			if count == 1 {
				// Let the version worker reach its blocked pass, then publish
				// another file that requires a later read-cache pass.
				time.Sleep(1100 * time.Millisecond)
				if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "second", Logs: []telemetry.Log{{TimeUnixNanos: 2}}}); err != nil {
					t.Fatal(err)
				}
				until := time.Now().Add(3 * time.Second)
				for time.Now().Before(until) {
					if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&count); err != nil {
						t.Fatal(err)
					}
					if count == 2 {
						return
					}
					time.Sleep(10 * time.Millisecond)
				}
				t.Fatal("blocked version pass delayed the next read-cache pass")
				return
			}
		}
	}
}

func TestReadCacheSemanticVersionRebuildsAllContributions(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Minute)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "semantic", Spans: []telemetry.Span{{TraceID: "semantic-trace", StartUnixNanos: at.UnixNano(), EndUnixNanos: at.UnixNano() + 1, IngestedAt: at.UnixNano()}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{`UPDATE read_trace_exemplars SET start_unix_nano=0`, `UPDATE read_resource_inventory SET first_seen=make_timestamp_ns(0)::TIMESTAMPTZ_NS`, `UPDATE read_cache_version SET version=5`, `INSERT INTO read_edge_buckets VALUES ('ns',now(),10)`, `INSERT INTO rollup_state VALUES ('edge_rollup_v2_substart',1,now()),('edge_rollup_v2_subwindow_end',2,now())`, `CREATE TABLE read_endpoints (value INTEGER)`, `CREATE TABLE read_logs (value INTEGER)`, `CREATE TABLE read_obsolete (value INTEGER)`,
		`INSERT INTO read_service_rollup (batch_id,namespace,bucket,service,spans) VALUES ('semantic','ns',now(),'svc',1)`, `INSERT INTO edge_rollup (namespace,bucket,caller,callee,calls) VALUES ('ns',now(),'a','b',1)`,
		`INSERT INTO version_rollup VALUES ('ns','svc','v1',now(),now())`, `INSERT INTO version_rollup_batches VALUES ('semantic',1)`,
		`INSERT INTO anomaly_log VALUES ('ns','svc','latency',now(),now(),'slow','bad')`, `INSERT INTO rollup_state VALUES ('service_rollup_v3',1,now())`} {
		if _, err := d.DB.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	if err := CreateCacheTables(d.DB); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"read_batches", "read_resource_inventory", "read_trace_exemplars", "read_edge_buckets",
		"read_service_rollup", "edge_rollup", "rollup_state", "version_rollup", "version_rollup_batches"} {
		var count int
		if err := d.DB.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatalf("%s survived semantic change: %d %v", table, count, err)
		}
	}
	// Anomaly history is detector output, not derived from Parquet: it survives.
	var anomalies int
	if err := d.DB.QueryRow(`SELECT count(*) FROM anomaly_log`).Scan(&anomalies); err != nil || anomalies != 1 {
		t.Fatalf("anomaly history after a version change: %d %v", anomalies, err)
	}
	if watermark, cursor := readEdgeRollupState(t, d); watermark != 0 || cursor != 0 {
		t.Fatalf("obsolete edge cursor survived: watermark=%d cursor=%d", watermark, cursor)
	}
	var resumeEnd int64
	if err := d.DB.QueryRow(`SELECT coalesce(max(last_ingested_unix_nano),0) FROM rollup_state WHERE cache_key=?`, edgeRollupSubWindowKey).Scan(&resumeEnd); err != nil || resumeEnd != 0 {
		t.Fatalf("obsolete edge window survived: end=%d err=%v", resumeEnd, err)
	}
	var obsolete int
	if err := d.DB.QueryRow(`SELECT count(*) FROM duckdb_tables() WHERE table_name IN ('read_obsolete','read_endpoints','read_logs')`).Scan(&obsolete); err != nil || obsolete != 0 {
		t.Fatalf("obsolete tables=%d: %v", obsolete, err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	var minStart int64
	if err := d.DB.QueryRow(`SELECT start_unix_nano FROM read_trace_exemplars`).Scan(&minStart); err != nil || minStart != at.UnixNano() {
		t.Fatalf("rebuilt bound=%d: %v", minStart, err)
	}
	var version int
	if err := d.DB.QueryRow(`SELECT version FROM read_cache_version`).Scan(&version); err != nil || version != readCacheVersion {
		t.Fatalf("version=%d: %v", version, err)
	}

	// A matching version preserves valid acknowledgements on the next startup.
	if err := CreateCacheTables(d.DB); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&obsolete); err != nil || obsolete != 1 {
		t.Fatalf("current cache discarded: %d %v", obsolete, err)
	}
}

func TestBroadSelectionRetainsCapturedFilesAcrossPublicationAndRetirement(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Add(-time.Hour)
	for i := range 64 {
		if err := commitRestoredFixture(repo, t.Context(), telemetrystore.Batch{ID: fmt.Sprintf("glob-%d", i), Spans: []telemetry.Span{{TraceID: "trace", SpanID: fmt.Sprint(i), StartUnixNanos: at.UnixNano(), IngestedAt: at.UnixNano()}}}); err != nil {
			t.Fatal(err)
		}
	}
	captured := repo.Parquet.BatchMetadata()
	pin := d.pinParquet()
	defer d.unpinParquet(pin)
	source := d.physicalSource("spans", captured)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "new-after-capture", Spans: []telemetry.Span{{TraceID: "new", StartUnixNanos: at.UnixNano(), IngestedAt: at.Add(time.Hour).UnixNano()}}}); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := d.DB.QueryRow("SELECT count(*) FROM (" + source + ")").Scan(&count); err != nil || count != 64 {
		t.Fatalf("captured rows=%d: %v", count, err)
	}
	narrow := d.physicalSource("spans", captured[:1])
	if strings.Contains(narrow, "*.batch") {
		t.Fatal("narrow selection used glob")
	}
	if err := d.DB.QueryRow("SELECT count(*) FROM (" + narrow + ")").Scan(&count); err != nil || count != 1 {
		t.Fatalf("narrow rows=%d: %v", count, err)
	}
	current := func(want int) {
		t.Helper()
		if err := d.QueryRowScan(t.Context(), []any{&count}, "SELECT count(*) FROM spans"); err != nil || count != want {
			t.Fatalf("current rows=%d want=%d: %v", count, want, err)
		}
	}
	current(65)
	if merged, err := repo.CompactParquet(t.Context(), d, 64); err != nil || merged < 2 {
		t.Fatalf("compact captured inputs=%d: %v", merged, err)
	}
	current(65)
	if err := d.DB.QueryRow("SELECT count(*) FROM (" + source + ")").Scan(&count); err != nil || count != 64 {
		t.Fatalf("pinned captured rows after compaction=%d: %v", count, err)
	}
	// Include the newly published batch's actual ingestion stamp as well as
	// the restored inputs, so the live catalog is completely retired.
	if _, err := repo.PruneParquetPass(t.Context(), d, time.Now().Add(time.Minute).UnixNano(), 128, time.Minute); err != nil {
		t.Fatal("prune captured inputs:", err)
	}
	current(0)
	if err := d.DB.QueryRow("SELECT count(*) FROM (" + source + ")").Scan(&count); err != nil || count != 64 {
		t.Fatalf("pinned captured rows after retention=%d: %v", count, err)
	}
}

func TestBatchFilenameIdentityWithRelativeDataDir(t *testing.T) {
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	relative, err := filepath.Rel(cwd, filepath.Join(t.TempDir(), "données-🙂"))
	if err != nil {
		t.Fatal(err)
	}
	d, repo := newBatchCacheTestAt(t, relative)
	for i := range readCacheBatchLimit {
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprint("relative", i), Spans: []telemetry.Span{{TraceID: fmt.Sprint(i), StartUnixNanos: 1, EndUnixNanos: 2, IngestedAt: 1}}, Logs: []telemetry.Log{{TimeUnixNanos: 1, IngestedAt: 1}}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_trace_exemplars WHERE batch_id IN (SELECT batch_id FROM read_batches)`).Scan(&count); err != nil || count != readCacheBatchLimit {
		t.Fatalf("relative cache batch identity=%d: %v", count, err)
	}
	active := repo.Parquet.BatchMetadata()
	if err := d.DB.QueryRow(`SELECT count(*) FROM (` + d.physicalSource("logs", active) + `)`).Scan(&count); err != nil || count != readCacheBatchLimit {
		t.Fatalf("relative glob identity=%d: %v", count, err)
	}
}

func TestPreparedReplacementDoesNotHoldCacheWriteGate(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "input", Logs: []telemetry.Log{{TimeUnixNanos: 1, IngestedAt: 1}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	// Hold the swap open. Preparation must release the cache write gate, and
	// cache passes keep running while the publication is in flight.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- d.PublishParquetReplacement(ctx, telemetry.BatchMetadata{ID: "output"}, []string{"input"}, func(ctx context.Context) error {
			<-ctx.Done()
			return ctx.Err()
		})
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		markers, err := batchMarkers(t.Context(), d.DB)
		if err != nil {
			t.Fatal(err)
		}
		if markers["output"] {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement was not prepared")
		}
		time.Sleep(time.Millisecond)
	}
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "new-input", Logs: []telemetry.Log{{TimeUnixNanos: 2, IngestedAt: 2}}}); err != nil {
		t.Fatal(err)
	}
	passCtx, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	unlock, err := d.cacheGate.LockContext(passCtx, writegate.ReadCache)
	if err != nil {
		t.Fatalf("preparation held cache gate behind publication: %v", err)
	}
	unlock()
	if _, err := d.RefreshReadCaches(passCtx); err != nil {
		t.Fatalf("worker blocked behind publication: %v", err)
	}
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil || !markers["output"] || !markers["new-input"] {
		t.Fatalf("prepared output lost or cache stalled behind publication: %v %v", markers, err)
	}
	cancel()
	if err := <-done; err == nil {
		t.Fatal("cancelled publication succeeded")
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil || markers["output"] || !markers["new-input"] {
		t.Fatalf("cache did not collect failed output and acknowledge new ingest: %v %v", markers, err)
	}
}

// Retention removes a retired batch's spans from a trace's score: the shared
// trace loses its retired error span, in the same scope as its kept span, and
// ranks below the remaining winner.
func TestRetentionRemovesRetiredSpansFromTraceRanking(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Hour)
	old := at.Add(-2 * time.Hour).UnixNano()
	if err := commitRestoredFixture(repo, t.Context(), telemetrystore.Batch{ID: "retire-scope", Spans: []telemetry.Span{{Namespace: "prod", ServiceName: "api", TraceID: "shared", StartUnixNanos: old, EndUnixNanos: old + 1, StatusCode: "STATUS_CODE_ERROR", IngestedAt: old}}}); err != nil {
		t.Fatal(err)
	}
	now := at.UnixNano()
	if err := commitRestoredFixture(repo, t.Context(), telemetrystore.Batch{ID: "keep-scope", Spans: []telemetry.Span{
		{Namespace: "prod", ServiceName: "api", TraceID: "shared", StartUnixNanos: now, EndUnixNanos: now + 1, IngestedAt: now},
		{Namespace: "prod", ServiceName: "api", TraceID: "winner", StartUnixNanos: now, EndUnixNanos: now + 1000, IngestedAt: now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	check := func(want []oracleRow) {
		t.Helper()
		for _, scope := range [][2]string{{"", ""}, {"prod", ""}, {"prod", "api"}} {
			w := queryrows.Window{Start: at.Add(-3 * time.Hour), End: at.Add(time.Minute), Kind: queryrows.TraceCandidateRead, Namespace: scope[0], Service: scope[1]}
			if got := completedTraces(t, d, w, traceExemplarDepth); !reflect.DeepEqual(got, want) {
				t.Fatalf("scope %v ranking=%v want %v", scope, got, want)
			}
		}
	}
	check([]oracleRow{{"prod", "shared", 1}, {"prod", "winner", 0}})
	if count, err := repo.PruneParquet(t.Context(), d, at.Add(-time.Hour).UnixNano(), 8); err != nil || count != 1 {
		t.Fatalf("prune=%d: %v", count, err)
	}
	retained := []oracleRow{{"prod", "winner", 0}, {"prod", "shared", 0}}
	check(retained)
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	check(retained)
	var retired int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_trace_exemplars WHERE batch_id='retire-scope'`).Scan(&retired); err != nil || retired != 0 {
		t.Fatalf("retired exemplars=%d: %v", retired, err)
	}
}

func TestTraceCacheFollowsMultipleCompactionLevels(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Hour)
	for i := range 64 {
		n := at.Add(time.Duration(i) * time.Second).UnixNano()
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprint("level", i), Spans: []telemetry.Span{{TraceID: "shared", StartUnixNanos: n, EndUnixNanos: n + 1, IngestedAt: n}}}); err != nil {
			t.Fatal(err)
		}
	}
	for range 4 {
		if _, err := d.RefreshReadCaches(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	for range 9 {
		if count, err := repo.CompactParquet(t.Context(), d, 8); err != nil || count != 8 {
			t.Fatalf("compact=%d: %v", count, err)
		}
	}
	if batches := repo.Parquet.BatchMetadata(); len(batches) != 1 || batches[0].Generation != 2 {
		t.Fatalf("replacement=%v", batches)
	}
	w := queryrows.Window{Start: at.Add(-time.Minute), End: at.Add(2 * time.Minute), Kind: queryrows.TraceCandidateRead}
	assertInventoryOracle(t, d, w, 1)
	var count int
	if err := d.QueryRowScan(queryrows.WithWindow(t.Context(), w), []any{&count}, `SELECT count(DISTINCT trace_id) FROM trace_exemplars`); err != nil || count != 1 {
		t.Fatalf("candidate=%d: %v", count, err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("retired markers=%d: %v", count, err)
	}
	if err := d.DB.QueryRow(`SELECT count(DISTINCT batch_id) FROM read_trace_exemplars`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("exemplar owners=%d: %v", count, err)
	}
}

func TestCompletedBatchWriterProgressesDuringAnalyticalTransaction(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "independent", Spans: []telemetry.Span{{TraceID: "trace", StartUnixNanos: 1, EndUnixNanos: 2, IngestedAt: 1}}}); err != nil {
		t.Fatal(err)
	}
	unlock := d.writeGate.Lock(writegate.RollupService)
	defer unlock()
	tx, err := d.writer().BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`INSERT INTO rollup_state VALUES ('blocked-analytical-pass',1,now())`); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, err := d.RefreshReadCaches(ctx); err != nil {
		t.Fatalf("cache stalled behind disjoint analytical write: %v", err)
	}
	markers, err := batchMarkers(ctx, d.DB)
	if err != nil || !markers["independent"] {
		t.Fatalf("independent batch not published: %v %v", markers, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func TestReadCacheRowBudgetAndOversizedFileProgress(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	old := make([]telemetry.Span, readCacheRowBudget+1)
	for i := range old {
		old[i] = telemetry.Span{TraceID: fmt.Sprint(i), StartUnixNanos: 1, EndUnixNanos: 2, IngestedAt: 1}
	}
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "oversized", Spans: old}); err != nil {
		t.Fatal(err)
	}
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "newest", Spans: []telemetry.Span{{TraceID: "newest", StartUnixNanos: 2, EndUnixNanos: 3, IngestedAt: 2}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil || !markers["newest"] || markers["oversized"] {
		t.Fatalf("row budget not respected: %v %v", markers, err)
	}
	// Steady ingest keeps a newer file pending at every pass; the file the
	// last pass stopped at still goes next.
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "newer", Spans: []telemetry.Span{{TraceID: "newer", StartUnixNanos: 3, EndUnixNanos: 4, IngestedAt: 3}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil || !markers["oversized"] {
		t.Fatalf("oversized file made no progress: %v %v", markers, err)
	}
	var count int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_trace_exemplars WHERE batch_id='oversized'`).Scan(&count); err != nil || count == 0 {
		t.Fatalf("oversized count=%d: %v", count, err)
	}
}

// More newer files than one pass takes arrive before every pass; the oldest
// file left still leads the next.
func TestReadCacheOldestFileLeadsPastTheBatchLimit(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "old", Spans: []telemetry.Span{{TraceID: "old", StartUnixNanos: 1, EndUnixNanos: 2, IngestedAt: 1}}}); err != nil {
		t.Fatal(err)
	}
	at := int64(10)
	for pass := range 3 {
		for range readCacheBatchLimit + 1 {
			at++
			if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprintf("new-%d", at), Spans: []telemetry.Span{{TraceID: fmt.Sprint(at), StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at}}}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := d.RefreshReadCaches(t.Context()); err != nil {
			t.Fatal(err)
		}
		markers, err := batchMarkers(t.Context(), d.DB)
		if err != nil {
			t.Fatal(err)
		}
		if markers["old"] != (pass > 0) {
			t.Fatalf("pass %d: old cached=%v", pass, markers["old"])
		}
	}
}

// A lead that failed is left out until its retry time, even when another file
// leads and succeeds, and is not backlog meanwhile; then it runs alone.
func TestReadCacheFailedLeadBacksOffAndRunsAlone(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	for i, id := range []string{"older", "failed", "newer"} {
		at := int64(i + 1)
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: id, Spans: []telemetry.Span{{TraceID: id, StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at}}}); err != nil {
			t.Fatal(err)
		}
	}
	d.cacheBlocked = "older"
	d.cacheFailures = map[string]cacheFailure{"failed": {failures: 1, retry: time.Now().Add(time.Hour)}}
	_, backlog, err := d.refreshReadCaches(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil || !markers["older"] || !markers["newer"] || markers["failed"] || backlog || len(d.cacheFailures) != 1 || d.cacheBlocked != "" {
		t.Fatalf("backoff pass: %v backlog=%v failed=%v blocked=%q %v", markers, backlog, d.cacheFailures, d.cacheBlocked, err)
	}
	if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: "newest", Spans: []telemetry.Span{{TraceID: "newest", StartUnixNanos: 9, EndUnixNanos: 10, IngestedAt: 9}}}); err != nil {
		t.Fatal(err)
	}
	d.cacheFailures["failed"] = cacheFailure{failures: 1, retry: time.Now().Add(-time.Second)}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil || !markers["failed"] || markers["newest"] || len(d.cacheFailures) != 0 || d.cacheBlocked != "newest" {
		t.Fatalf("retry pass: %v failed=%v blocked=%q %v", markers, d.cacheFailures, d.cacheBlocked, err)
	}
}

// A lead whose pass fails is narrowed with its company; only failing alone
// earns a backoff, so an innocent lead is never held back and fresh files
// keep caching. The backoff clock is the test's: a retry boundary is crossed
// only when the test advances it, so a slow -race run cannot let a cooled file
// rejoin a pass with fresh files and fail it beside fresh-11.
func TestReadCacheBlamesOnlyFilesThatFailAlone(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	d.now = func() time.Time { return now }
	at := int64(0)
	commit := func(id string) {
		at++
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: id, Spans: []telemetry.Span{{TraceID: id, StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at}}}); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"bad-a", "bad-b"} {
		commit(id)
		if err := os.Remove(filepath.Join(d.repository.Parquet.BatchPath(id), "spans.parquet")); err != nil {
			t.Fatal(err)
		}
	}
	commit("good")
	d.cacheBlocked = "good"
	// The innocent lead fails beside the bad files, then caches as its half succeeds.
	for pass := range 12 {
		commit(fmt.Sprintf("fresh-%02d", pass))
		_, _ = d.RefreshReadCaches(t.Context())
	}
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil {
		t.Fatal(err)
	}
	if !markers["good"] || markers["bad-a"] || markers["bad-b"] {
		t.Fatalf("markers=%v", markers)
	}
	if _, ok := d.cacheFailures["good"]; ok || len(d.cacheFailures) != 2 {
		t.Fatalf("failure records %v", d.cacheFailures)
	}
	// The clock never moved, so each file failed alone once and waits out the
	// first, one-second backoff; neither the pass count nor a slow run expired it.
	retry := now.Add(time.Second)
	for id, f := range d.cacheFailures {
		if f.failures != 1 || !f.retry.Equal(retry) {
			t.Fatalf("%s failure record %+v, want one failure retrying at %v", id, f, retry)
		}
	}
	if !markers["fresh-11"] {
		t.Fatalf("fresh files stopped caching: %v", markers)
	}

	// One nanosecond before the boundary both files still cool: a newly
	// committed file caches and neither failure record moves.
	now = retry.Add(-time.Nanosecond)
	commit("before-retry")
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil {
		t.Fatal(err)
	}
	if !markers["before-retry"] {
		t.Fatalf("file committed before the retry boundary did not cache: %v", markers)
	}
	for id, f := range d.cacheFailures {
		if f.failures != 1 || !f.retry.Equal(retry) {
			t.Fatalf("%s retried before its boundary: %+v", id, f)
		}
	}

	// At the boundary the oldest cooled file runs alone and backs off to two
	// seconds; the newer one keeps its record and waits its turn.
	now = retry
	if _, err := d.RefreshReadCaches(t.Context()); err == nil {
		t.Fatal("retry of a batch whose Parquet is gone succeeded")
	}
	if f := d.cacheFailures["bad-a"]; f.failures != 2 || !f.retry.Equal(now.Add(2*time.Second)) {
		t.Fatalf("bad-a after its retry: %+v", f)
	}
	if f := d.cacheFailures["bad-b"]; f.failures != 1 || !f.retry.Equal(retry) {
		t.Fatalf("bad-b retried before its turn: %+v", f)
	}
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil {
		t.Fatal(err)
	}
	if markers["bad-a"] || markers["bad-b"] {
		t.Fatalf("failed files cached: %v", markers)
	}
}

// Fresh files that fail beside other fresh files, with nothing older to
// lead, are each narrowed to alone in halves, and no failing file rejoins a
// pass with fresh files on the way; the rest cache once it is found.
func TestReadCacheIsolatesFailingFilesInHalves(t *testing.T) {
	for _, bad := range [][]string{{"file-5"}, {"file-1", "file-6"}, {"file-0", "file-3"}} {
		t.Run(strings.Join(bad, ","), func(t *testing.T) {
			d, repo := newBatchCacheTest(t)
			for i := range 8 {
				id := fmt.Sprintf("file-%d", i)
				at := int64(i + 1)
				if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: id, Spans: []telemetry.Span{{TraceID: id, StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at}}}); err != nil {
					t.Fatal(err)
				}
			}
			for _, id := range bad {
				if err := os.Remove(filepath.Join(d.repository.Parquet.BatchPath(id), "spans.parquet")); err != nil {
					t.Fatal(err)
				}
			}
			// A fresh file arrives before every pass. Only the first pass may
			// fail with fresh files in it: every later failure is a suspect
			// group's, so no failing file rejoins fresh files on the way.
			freshFailures, at := 0, int64(100)
			for pass := 0; pass < 12 && (len(d.cacheSuspects) > 0 || pass == 0); pass++ {
				at++
				if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: fmt.Sprintf("fresh-%d", at), Spans: []telemetry.Span{{TraceID: fmt.Sprint(at), StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at}}}); err != nil {
					t.Fatal(err)
				}
				suspecting := len(d.cacheSuspects) > 0
				if _, err := d.RefreshReadCaches(t.Context()); err != nil && !suspecting {
					freshFailures++
				}
			}
			if len(d.cacheSuspects) != 0 || freshFailures != 1 {
				t.Fatalf("suspects=%v failed passes with fresh files=%d", d.cacheSuspects, freshFailures)
			}
			// The fresh files that waited cache in one pass.
			if _, err := d.RefreshReadCaches(t.Context()); err != nil {
				t.Fatal(err)
			}
			markers, err := batchMarkers(t.Context(), d.DB)
			if err != nil {
				t.Fatal(err)
			}
			for fresh := int64(101); fresh <= at; fresh++ {
				if id := fmt.Sprintf("fresh-%d", fresh); !markers[id] {
					t.Fatalf("%s uncached", id)
				}
			}
			for i := range 8 {
				id := fmt.Sprintf("file-%d", i)
				_, failed := d.cacheFailures[id]
				if isBad := slices.Contains(bad, id); markers[id] == isBad || failed != isBad {
					t.Fatalf("%s cached=%v failed=%v: %v", id, markers[id], failed, d.cacheFailures)
				}
			}
		})
	}
}

// Through the worker: a file failing alone backs off by itself, so its
// failures neither back the worker off nor keep newer files uncached.
func TestReadCacheWorkerCachesFreshFilesPastAFailingFile(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := int64(0)
	commit := func(id string) {
		at++
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: id, Spans: []telemetry.Span{{TraceID: id, StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at}}}); err != nil {
			t.Fatal(err)
		}
	}
	commit("bad")
	if err := os.Remove(filepath.Join(d.repository.Parquet.BatchPath("bad"), "spans.parquet")); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); d.runReadCacheLoop(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	// Each fresh file arrives after the failing file has retried, and backed
	// off, a few times; the worker must still cache it within a second or two.
	for i := range 3 {
		time.Sleep(3 * time.Second)
		id := fmt.Sprintf("fresh-%d", i)
		commit(id)
		deadline := time.Now().Add(2500 * time.Millisecond)
		for {
			var n int
			if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches WHERE batch_id=?`, id).Scan(&n); err != nil {
				t.Fatal(err)
			}
			if n == 1 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s not cached past a failing file", id)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}

func TestReadCacheBudgetsAllSignalsAndReportsInventoryWork(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	logs := make([]telemetry.Log, readCacheRowBudget)
	for i := range logs {
		logs[i] = telemetry.Log{TimeUnixNanos: 2, IngestedAt: 2}
	}
	for _, b := range []telemetrystore.Batch{
		{ID: "older-trace", Spans: []telemetry.Span{{TraceID: "older", StartUnixNanos: 1, EndUnixNanos: 2, IngestedAt: 1}}},
		{ID: "log-heavy-trace", Spans: []telemetry.Span{{TraceID: "mixed", StartUnixNanos: 2, EndUnixNanos: 3, IngestedAt: 2}}, Logs: logs},
		{ID: "log-only", Logs: []telemetry.Log{{TimeUnixNanos: 3, IngestedAt: 3}}},
	} {
		if err := repo.Commit(t.Context(), b); err != nil {
			t.Fatal(err)
		}
	}
	written, err := d.RefreshReadCaches(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil || len(markers) != 1 || !markers["log-only"] || written != 4 {
		t.Fatalf("all-signal budget/work: %v written=%d err=%v", markers, written, err)
	}
	if got := metricFamily(t, "pitot_read_cache_pending_batches").Metric[0].GetGauge().GetValue(); got != 3 {
		t.Fatalf("pending all-signal gauge=%v want 3", got)
	}
	if got := metricFamily(t, "pitot_read_cache_pending_spans").Metric[0].GetGauge().GetValue(); got != 2 {
		t.Fatalf("pending spans gauge=%v want 2", got)
	}
	written, err = d.RefreshReadCaches(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	// The oldest file left leads, beside the oversized newer one.
	markers, err = batchMarkers(t.Context(), d.DB)
	if err != nil || len(markers) != 3 || written != 14 {
		t.Fatalf("oversized mixed batch: %v written=%d err=%v", markers, written, err)
	}
}

// The same trace_id in two namespaces ranks as two traces, and retiring one
// namespace's error span changes only that identity.
func TestRetentionRanksTraceIdentityPerNamespace(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Hour)
	old, now := at.Add(-2*time.Hour).UnixNano(), at.UnixNano()
	for _, batch := range []telemetrystore.Batch{
		{ID: "retire-a", Spans: []telemetry.Span{{Namespace: "a", TraceID: "shared", ServiceName: "retired", StartUnixNanos: old, EndUnixNanos: old + 1, IngestedAt: old, StatusCode: "STATUS_CODE_ERROR"}}},
		{ID: "keep-a", Spans: []telemetry.Span{{Namespace: "a", TraceID: "shared", ServiceName: "api", StartUnixNanos: now, EndUnixNanos: now + 10, IngestedAt: now}}},
		{ID: "keep-b", Spans: []telemetry.Span{{Namespace: "b", TraceID: "shared", ServiceName: "worker", StartUnixNanos: now + 20, EndUnixNanos: now + 30, IngestedAt: now, StatusCode: "STATUS_CODE_ERROR"}}},
	} {
		if err := commitRestoredFixture(repo, t.Context(), batch); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	if count, err := repo.PruneParquet(t.Context(), d, at.Add(-time.Hour).UnixNano(), 8); err != nil || count != 1 {
		t.Fatalf("prune=%d: %v", count, err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	w := queryrows.Window{Start: at.Add(-3 * time.Hour), End: at.Add(time.Minute)}
	if got, want := completedTraces(t, d, w, traceExemplarDepth), []oracleRow{{"b", "shared", 1}, {"a", "shared", 0}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("ranking=%v want %v", got, want)
	}
}
