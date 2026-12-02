package engine

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"testing/synctest"
	"time"

	"github.com/labstack/pitot/internal/readpressure"
	"github.com/labstack/pitot/internal/telemetry"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
)

func TestReadCacheYieldsBetweenCompleteBatches(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	for _, id := range []string{"one", "two"} {
		logs := make([]telemetry.Log, readCacheRowBudget+1)
		for i := range logs {
			logs[i] = telemetry.Log{TimeUnixNanos: int64(i + 1), ServiceName: "api"}
		}
		if err := repo.Commit(t.Context(), telemetrystore.Batch{ID: id, Logs: logs}); err != nil {
			t.Fatal(err)
		}
	}
	checks := 0
	d.SetReadPressure(func() bool {
		checks++
		var n int
		if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&n); err != nil || n != 1 {
			t.Errorf("previous cache chunk not committed: %d %v", n, err)
		}
		return false
	})
	for range 2 {
		if _, err := d.RefreshReadCaches(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if checks != 1 {
		t.Fatalf("pressure checked %d times for two chunks", checks)
	}
	var n int
	if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("cache pass skipped batches: %d %v", n, err)
	}
}

func TestAffectedKeysYieldsEveryChunk(t *testing.T) {
	db := openTestDuck(t)
	var signal readpressure.Signal
	checks, runs := 0, 0
	signal.Set(func() bool { checks++; return false })
	ctx := readpressure.WithSignal(t.Context(), &signal)
	err := forAffectedKeys(ctx, db, `SELECT i FROM range(1001) t(i)`, nil, "i", "?", func(string, []any) error { runs++; return nil })
	if err != nil || checks != 1 || runs != 2 {
		t.Fatalf("checks=%d runs=%d err=%v", checks, runs, err)
	}
}

func TestBackgroundLanesAdmitIndependentWriters(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	commitWatermarkSpan(t, repo, "input")
	checkBlocked := func(t *testing.T, refresh func(context.Context) (int64, error)) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
		defer cancel()
		if _, err := refresh(ctx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("refresh with its lane occupied returned %v", err)
		}
	}
	checkProgress := func(t *testing.T, refresh func(context.Context) (int64, error)) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		if n, err := refresh(ctx); err != nil || n == 0 {
			t.Fatalf("refresh with its lane free wrote %d rows: %v", n, err)
		}
	}
	t.Run("analytical lane held", func(t *testing.T) {
		release, err := d.lockBackground(t.Context(), analyticalBackground)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		checkBlocked(t, d.refreshServiceRollup)
		checkProgress(t, d.RefreshReadCaches)
	})
	t.Run("cache lane held", func(t *testing.T) {
		release, err := d.lockBackground(t.Context(), cacheBackground)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		checkBlocked(t, d.RefreshReadCaches)
		checkProgress(t, d.refreshServiceRollup)
	})
	t.Run("maintenance holds both lanes", func(t *testing.T) {
		release, err := d.lockAllBackground(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		checkBlocked(t, d.refreshServiceRollup)
		checkBlocked(t, d.RefreshReadCaches)
	})
}

func TestCancelledMaintenanceReturnsAnalyticalLane(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d := &Duck{}
		releaseCache := d.tryLockBackground(cacheBackground)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done := make(chan error, 1)
		go func() {
			_, err := d.lockAllBackground(ctx)
			done <- err
		}()
		synctest.Wait()
		if d.tryLockBackground(analyticalBackground) != nil {
			t.Fatal("maintenance waited for the cache lane before acquiring the analytical lane")
		}
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatalf("maintenance waiting for cache lane returned %v", err)
		}
		releaseCache()
		release, err := d.lockAllBackground(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		release()
		release()
	})
}

func TestCacheTransferCommitsDuringServiceRollup(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	at := time.Now().UTC().Truncate(time.Hour).UnixNano()
	const inputs = 8
	// Force a second affected-key chunk so the service pass yields with its
	// first chunk written and the transaction still open on the first connection.
	points := make([]telemetry.Metric, affectedKeyChunkSize+1)
	for i := range points {
		points[i] = telemetry.Metric{Name: "system.memory.usage", Type: "gauge", ServiceName: fmt.Sprintf("service-%d", i), TimeUnixNanos: at, IngestedAt: at}
	}
	// All inputs belong to the same compaction hour.
	for i := range inputs {
		id := fmt.Sprintf("input-%d", i)
		batch := telemetrystore.Batch{ID: id, Spans: []telemetry.Span{{
			TraceID: id, SpanID: id, ServiceName: "api", StartUnixNanos: at, EndUnixNanos: at + 1, IngestedAt: at,
		}}}
		if i == 0 {
			batch.Metrics = points
		}
		if err := commitRestoredFixture(repo, t.Context(), batch); err != nil {
			t.Fatal(err)
		}
	}
	d.publicationBounds = restoredPublicationBounds(repo)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	paused, resume, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	d.SetReadPressure(func() bool {
		d.SetReadPressure(nil)
		close(paused)
		select {
		case <-resume:
		case <-ctx.Done():
		}
		return false
	})
	var rollupErr error
	go func() {
		defer close(done)
		_, rollupErr = d.refreshServiceRollup(ctx)
	}()
	defer func() { cancel(); <-done }()
	select {
	case <-paused:
	case <-done:
		t.Fatalf("rollup finished before writing a chunk: %v", rollupErr)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}

	if _, err := d.RefreshReadCaches(ctx); err != nil {
		t.Fatal(err)
	}
	if n, err := repo.CompactParquet(ctx, d, inputs); err != nil || n != inputs {
		t.Fatalf("compacted %d inputs: %v", n, err)
	}
	active := repo.Parquet.BatchMetadata()
	if len(active) != 1 {
		t.Fatalf("expected one replacement, got %d active batches", len(active))
	}
	// Check before the refresh worker can replay a deferred transfer.
	markers, err := batchMarkers(ctx, d.DB)
	if err != nil || !markers[active[0].ID] {
		t.Fatalf("missing committed replacement marker during rollup: %v", err)
	}
	close(resume)
	<-done
	if rollupErr != nil {
		t.Fatal(rollupErr)
	}
	if n, err := d.RefreshReadCaches(ctx); err != nil || n != 0 {
		t.Fatalf("retiring input contributions rebuilt %d rows: %v", n, err)
	}
	d.markCheckpointPending()
	if err := d.runPendingCheckpoint(ctx); err != nil {
		t.Fatal(err)
	}
	if ok, _, failures, err := d.CheckpointHealth(); ok.IsZero() || failures != 0 || err != nil {
		t.Fatalf("checkpoint last success=%v failures=%d: %v", ok, failures, err)
	}
	var spans, metricOnly, exemplars, owners, cached int
	if err := d.QueryRowScan(ctx, []any{&spans, &metricOnly}, `SELECT sum(spans),count(*) FILTER(WHERE spans=0) FROM service_rollup`); err != nil || spans != inputs || metricOnly != len(points) {
		t.Fatalf("committed rollup spans=%d metric-only=%d: %v", spans, metricOnly, err)
	}
	if err := d.DB.QueryRowContext(ctx, exemplarOwnersQuery).Scan(&exemplars, &owners, &cached); err != nil || exemplars != inputs || owners != 1 || cached != 1 {
		t.Fatalf("committed cache exemplars=%d owners=%d markers=%d: %v", exemplars, owners, cached, err)
	}
}

func TestVersionRollupRunsInRollupTick(t *testing.T) {
	d, repo := newBatchCacheTest(t)
	if err := repo.Commit(t.Context(), resourceBatch("version", []int64{time.Now().UnixNano()}, map[string]any{"service.version": "v1"})); err != nil {
		t.Fatal(err)
	}
	checks := 0
	d.SetReadPressure(func() bool { checks++; return false })
	if _, err := d.rollupOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := d.DB.QueryRow(`SELECT count(*) FROM version_rollup_batches`).Scan(&n); err != nil || n != 1 || checks == 0 {
		t.Fatalf("version tick markers=%d checks=%d %v", n, checks, err)
	}
}
