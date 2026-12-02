package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/engine/writegate"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/telemetry"
)

// Interpose only on the real catalog swap, after the synchronous fold or
// deferral decision. A read opened here remains pinned across publication.
type observingPublisher struct {
	*Duck
	observe func(context.Context, string, func(context.Context) error) error
}

func (p observingPublisher) PublishParquetReplacement(ctx context.Context, output telemetry.BatchMetadata, inputs []string, swap func(context.Context) error) error {
	return p.Duck.PublishParquetReplacement(ctx, output, inputs, func(ctx context.Context) error { return p.observe(ctx, output.ID, swap) })
}

func TestAdditiveRollupsAcrossCatalogSwap(t *testing.T) {
	for _, busy := range []bool{false, true} {
		t.Run(fmt.Sprintf("busy=%v", busy), func(t *testing.T) {
			d, repo := newBatchCacheTest(t)
			at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
			const inputs = 8
			for i := range inputs {
				b := rollupSnapshotBatch(fmt.Sprint("input-", i), at.Add(time.Duration(i)*time.Second), at.Add(time.Duration(i)*time.Second), 1)
				b.Spans[0].StatusCode = "STATUS_CODE_ERROR"
				b.Spans[0].DurationMS = []float64{1, 2, 4}[i%3]
				b.Metrics[0].ServiceName = "metric-only"
				if err := repo.Commit(t.Context(), b); err != nil {
					t.Fatal(err)
				}
				if i == 3 {
					if _, err := d.RefreshReadCaches(t.Context()); err != nil {
						t.Fatal(err)
					}
				}
			}
			// One result per logical key. All files share the same projected identity.
			// Bins 0, 8 and 16 represent 1, 2 and 4 ms, respectively.
			const q = `SELECT (SELECT count(*) FROM span_rollup WHERE spans=8 AND duration_sum=17 AND duration_min=1 AND duration_max=4 AND hist=map([0,8,16],[3,3,2]::UBIGINT[])),
 (SELECT count(*) FROM log_rollup WHERE logs=8),
 (SELECT count(*) FROM resource_rollup WHERE epoch_ns(last_seen)-epoch_ns(first_seen)=7000000000),
 (SELECT count(*) FROM service_rollup WHERE service='svc' AND spans=8 AND served_spans=8 AND error_spans=8 AND log_count=8),
 (SELECT count(*) FROM service_rollup WHERE service='metric-only' AND spans=0 AND served_spans=0 AND error_spans=0 AND log_count=0)`
			check := func(ctx context.Context) error {
				var n [5]int
				if err := d.QueryRowScan(ctx, []any{&n[0], &n[1], &n[2], &n[3], &n[4]}, q); err != nil {
					return err
				}
				if n != [5]int{1, 1, 3, 1, 1} {
					return fmt.Errorf("unexpected summary populations %v", n)
				}
				return nil
			}
			ctx := t.Context()
			horizon, _, _ := repo.PublicationBounds()
			completed, err := d.CompletedServiceRollupMinute(ctx)
			if err != nil || !completed.Equal(time.Unix(0, horizon).UTC().Truncate(time.Minute)) {
				t.Fatalf("completed service minute %v for publication horizon %d: %v", completed, horizon, err)
			}
			// The first half of the catalog is cached and the second half is raw.
			if err := check(ctx); err != nil {
				t.Fatal(err)
			}
			if _, err := d.RefreshReadCaches(ctx); err != nil {
				t.Fatal(err)
			}
			if err := check(ctx); err != nil {
				t.Fatal(err)
			}
			publisher := observingPublisher{d, func(ctx context.Context, id string, swap func(context.Context) error) error {
				markers, err := batchMarkers(ctx, d.DB)
				if err != nil {
					return err
				}
				if markers[id] == busy {
					return fmt.Errorf("replacement marker=%v before swap with busy=%v", markers[id], busy)
				}
				rows, err := d.QueryContext(ctx, q)
				if err != nil {
					return err
				}
				defer rows.Close()
				if err := swap(ctx); err != nil {
					return err
				}
				if !rows.Next() {
					return fmt.Errorf("pinned read returned no result: %v", rows.Err())
				}
				var n [5]int
				if err := rows.Scan(&n[0], &n[1], &n[2], &n[3], &n[4]); err != nil {
					return err
				}
				if n != [5]int{1, 1, 3, 1, 1} {
					return fmt.Errorf("pinned read across swap: %v", n)
				}
				return check(ctx)
			}}
			func() {
				if busy {
					release := d.cacheGate.Lock(writegate.ReadCache)
					defer release()
				}
				if n, err := repo.CompactParquet(ctx, publisher, inputs); err != nil || n != inputs {
					t.Fatalf("compact %d: %v", n, err)
				}
			}()
			if n, err := d.RefreshReadCaches(ctx); err != nil || n != 0 {
				t.Fatalf("folded output rebuilt %d rows: %v", n, err)
			}
			if err := check(ctx); err != nil {
				t.Fatal(err)
			}
			for _, name := range additiveRollups {
				requireSnapshotCount(t, d, "SELECT count(DISTINCT batch_id) FROM read_"+name, 1)
			}
		})
	}
}

func TestSpanRollupPredicatesReachCacheScans(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	for i := range 3 {
		b := panelRollupKeyBatch(fmt.Sprint("batch-", i), at.Add(time.Duration(i)*time.Minute), 3, false)
		b.Spans[0].Namespace = "other"
		if err := repo.Commit(t.Context(), b); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	tx, err := d.DB.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	statement, err := d.bindSnapshot(t.Context(), tx, `SELECT * FROM span_rollup WHERE namespace=? AND service=? AND bucket>=?::TIMESTAMP_NS AND bucket<?::TIMESTAMP_NS`, allTime)
	if err != nil {
		t.Fatal(err)
	}
	var key, encoded string
	if err := tx.QueryRow("EXPLAIN (FORMAT JSON) "+statement, "ns'", "svc-0001", at.Add(time.Minute), at.Add(2*time.Minute)).Scan(&key, &encoded); err != nil {
		t.Fatal(err)
	}
	type operator struct {
		Name     string
		Extra    map[string]any `json:"extra_info"`
		Children []json.RawMessage
	}
	scans := 0
	var visit func(json.RawMessage)
	visit = func(data json.RawMessage) {
		var op operator
		if err := json.Unmarshal(data, &op); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(fmt.Sprint(op.Extra["Table"]), "read_span_rollup") {
			scans++
			filters := fmt.Sprint(op.Extra["Filters"])
			for _, field := range []string{"bucket", "namespace", "service"} {
				if !strings.Contains(filters, field) {
					t.Errorf("cache scan missing %s: %s", field, filters)
				}
			}
		}
		for _, child := range op.Children {
			visit(child)
		}
	}
	var roots []json.RawMessage
	if err := json.Unmarshal([]byte(encoded), &roots); err != nil {
		t.Fatal(err)
	}
	for _, root := range roots {
		visit(root)
	}
	if scans == 0 {
		t.Fatal(encoded)
	}
}

func TestWatermarkChunksBindOnlyOverlappingFiles(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-48 * time.Hour)
	for i, offset := range []time.Duration{0, 12 * time.Hour, 24 * time.Hour} {
		b := rollupSnapshotBatch(fmt.Sprint("bucket-", i), at.Add(offset), at.Add(offset), 1)
		if err := repo.Commit(t.Context(), b); err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	tx, err := d.writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	// Exactly one full chunk at the old minute, followed by one late key. Insert
	// the late key first to make the ORDER BY material to the observed bounds.
	if _, err := tx.Exec(`CREATE TEMP TABLE service_pass_affected AS SELECT 'ns' namespace,
 CASE WHEN i=0 THEN $1::TIMESTAMP_NS ELSE $2::TIMESTAMP_NS END bucket,'svc-'||i service,family
 FROM range(1001) t(i), (VALUES ('endpoint'),('receiver')) families(family)`, at.Add(24*time.Hour), at); err != nil {
		t.Fatal(err)
	}
	captured := repo.Parquet.BatchMetadata()
	var windows []queryrows.Window
	_, err = refreshDashboardRollups(ctx, tx, func(w queryrows.Window) error {
		windows = append(windows, w)
		if _, err := d.bindRollupSnapshotFiles(ctx, tx, captured, &w); err != nil {
			return err
		}
		var spans, metrics int
		if err := tx.QueryRow("SELECT (SELECT count(*) FROM spans),(SELECT count(*) FROM metrics)").Scan(&spans, &metrics); err != nil {
			return err
		}
		if spans != 1 || metrics != 1 {
			return fmt.Errorf("chunk bound %d spans, %d metrics", spans, metrics)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(windows) != 4 {
		t.Fatal(windows)
	}
	for i, w := range windows {
		want := at.Add(time.Duration(i%2) * 24 * time.Hour)
		if !w.Start.Equal(want) || !w.End.Equal(want.Add(time.Minute)) {
			t.Fatal(w)
		}
	}
}

// Both terminal minutes are shorter than a calendar minute in TIMESTAMP_NS.
func TestSummaryMinuteIncludesFiniteTimestampExtremes(t *testing.T) {
	db := openTestDuck(t)
	for _, ns := range []int64{firstFiniteNanos, firstWholeMinute - 1, -1, 0, allTime.End.UnixNano() - 1} {
		var bucket int64
		if err := db.QueryRow("SELECT epoch_ns("+minuteBucketSQL("clock")+") FROM (SELECT make_timestamp_ns(?::BIGINT) AS clock) s", ns).Scan(&bucket); err != nil || bucket != floorMinute(ns) {
			t.Fatalf("bucket for %d = %d, want %d: %v", ns, bucket, floorMinute(ns), err)
		}
	}
}

func TestAdditiveSnapshotPrunesFilesAndRowsToWholeMinutes(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	for i, id := range []string{"old", "middle", "new"} {
		event := at.Add(time.Duration(i-1) * time.Hour)
		b := rollupSnapshotBatch(id, event, event, 1)
		if id == "middle" {
			// A footer overlap admits the file, but only one of its minutes
			// belongs in the raw aggregates.
			extra := rollupSnapshotBatch("outside", at.Add(10*time.Minute), at.Add(10*time.Minute), 1)
			b.Spans = append(b.Spans, extra.Spans...)
			b.Logs = append(b.Logs, extra.Logs...)
			b.Metrics = append(b.Metrics, extra.Metrics...)
		}
		if err := repo.Commit(t.Context(), b); err != nil {
			t.Fatal(err)
		}
	}
	w := queryrows.Window{Start: at, End: at.Add(time.Minute)}
	check := func(ctx context.Context, name string, w queryrows.Window, pruned, warm bool) {
		t.Helper()
		tx, err := d.DB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		bound, err := d.bindSnapshot(ctx, tx, "SELECT count(*) FROM "+name, w)
		if err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"old", "middle", "new"} {
			needle := id + ".batch/"
			if warm {
				needle = sqlLiteral(id)
			}
			if strings.Contains(bound, needle) != (!pruned || id == "middle") {
				t.Fatalf("%s: wrong batch selection for %s (pruned=%v, cached=%v)", name, id, pruned, warm)
			}
		}
		var count int
		want := 4
		if pruned {
			want = 1
		}
		if name == "resource_rollup" {
			want *= 3
		}
		if err := tx.QueryRowContext(ctx, bound).Scan(&count); err != nil || count != want {
			t.Fatalf("%s: got %d groups, want %d: %v", name, count, want, err)
		}
	}
	for _, warm := range []bool{false, true} {
		if warm {
			if _, err := d.RefreshReadCaches(t.Context()); err != nil {
				t.Fatal(err)
			}
		}
		for _, name := range additiveRollups {
			check(t.Context(), name, w, true, warm)
		}
		// A read ending partway through a minute still needs events in the
		// entire bucket. The middle event is at its first nanosecond.
		check(t.Context(), "span_rollup", queryrows.Window{Start: at.Add(time.Second), End: at.Add(2 * time.Second)}, true, warm)
		check(queryrows.WithWindowColumns(t.Context(), []string{"bucket"}), "resource_rollup", w, true, warm)
		check(queryrows.WithWindowColumns(t.Context(), []string{"SERVICE_ROLLUP.bucket"}), "service_rollup", w, true, warm)
		check(queryrows.WithWindowColumns(t.Context(), []string{"span_rollup.bucket"}), "service_rollup", w, false, warm)
		check(queryrows.WithWindowColumns(t.Context(), []string{"first_seen"}), "resource_rollup", w, false, warm)
		check(t.Context(), "span_rollup", allTime, false, warm)
	}
}

func TestAdditiveRetentionAndSkewPreserveCachedMinutes(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	future := time.Now().UTC().Truncate(time.Minute).Add(2 * time.Hour)
	event := future.Add(45 * time.Second)
	if err := repo.Commit(t.Context(), rollupSnapshotBatch("future", event, event, 1)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.RefreshReadCaches(t.Context()); err != nil {
		t.Fatal(err)
	}
	d.cfg.IngestMaxFutureSkew = time.Minute
	requireSnapshotCount(t, d, "SELECT count(*) FROM span_rollup", 0)
	if err := d.pruneRollupCache(t.Context()); err != nil {
		t.Fatal(err)
	}
	requireSnapshotCount(t, d, "SELECT count(*) FROM read_batches WHERE batch_id='future'", 1)
	d.cfg.IngestMaxFutureSkew = 3 * time.Hour
	requireSnapshotCount(t, d, "SELECT count(*) FROM span_rollup WHERE spans=1", 1)

	d.cfg.RetentionDays = 1
	batches := repo.Parquet.BatchMetadata()
	markers, err := batchMarkers(t.Context(), d.DB)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		now  time.Time
		want int
	}{
		{future.Add(24*time.Hour + 30*time.Second), 1},
		{future.Add(24*time.Hour + time.Minute), 0},
	} {
		source := d.additiveSource("span_rollup", batches, markers, allTime, tc.now)
		var n int
		if err := d.DB.QueryRow("SELECT count(*) FROM (" + source + ")").Scan(&n); err != nil || n != tc.want {
			t.Fatalf("retained groups at %v: got %d want %d: %v", tc.now, n, tc.want, err)
		}
	}
}

func TestRollupWindowRoundsOutwardAtNanosecondLimits(t *testing.T) {
	db := openTestDuck(t)
	for _, tc := range []struct{ lo, hi, wantLo, wantHi int64 }{
		{-1, 1, -minuteNanos, minuteNanos},
		{-minuteNanos, 0, -minuteNanos, 0},
		{firstFiniteNanos + 1, firstWholeMinute - 1, firstFiniteNanos, firstWholeMinute},
		{allTime.End.UnixNano() - 2, allTime.End.UnixNano() - 1, floorMinute(allTime.End.UnixNano()), allTime.End.UnixNano()},
	} {
		w := rollupMinuteWindow(queryrows.Window{Start: time.Unix(0, tc.lo), End: time.Unix(0, tc.hi)})
		if w.Start.UnixNano() != tc.wantLo || w.End.UnixNano() != tc.wantHi {
			t.Fatalf("[%d,%d): %v", tc.lo, tc.hi, w)
		}
		var inside bool
		if err := db.QueryRow("SELECT "+windowPredicate("clock", w)+" FROM (SELECT make_timestamp_ns(?::BIGINT)::TIMESTAMPTZ_NS AS clock)", tc.lo).Scan(&inside); err != nil || !inside {
			t.Fatalf("[%d,%d) excluded %d: %v", tc.wantLo, tc.wantHi, tc.lo, err)
		}
	}
}
