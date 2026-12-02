package query

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/config"
	"github.com/labstack/pitot/internal/metrics"
	"github.com/labstack/pitot/internal/observability"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/telemetry"
)

// cacheEngine counts reads, and can hold them until release closes or
// fail them all.
type cacheEngine struct {
	Engine
	calls   atomic.Int64
	release chan struct{}
	fail    atomic.Bool
}

func (c *cacheEngine) QueryContext(ctx context.Context, query string, args ...any) (queryrows.Rows, error) {
	c.calls.Add(1)
	if c.release != nil {
		select {
		case <-c.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if c.fail.Load() {
		return nil, errors.New("disk on fire")
	}
	return c.Engine.QueryContext(ctx, query, args...)
}

func cachedExecutor(t *testing.T) (*Executor, *cacheEngine, *atomic.Int64) {
	t.Helper()
	e := newFixtureExecutor(t)
	counting := &cacheEngine{Engine: e.engine}
	e.engine = counting
	e.SetCacheTTL(10 * time.Second)
	var offset atomic.Int64
	base := fixtureStart.Add(time.Hour)
	e.now = func() time.Time { return base.Add(time.Duration(offset.Load())) }
	t.Cleanup(e.Close)
	return e, counting, &offset
}

func cacheDashboard() Dashboard {
	return Dashboard{Name: "Cache", Time: Time{Range: "1h"}, Panels: []Panel{
		{ID: "by_service", Title: "By service", Viz: "table", Query: &Spec{From: "spans", Measures: []string{"count()"}, By: []string{"service"}}},
	}}
}

func runOne(t *testing.T, e *Executor, req RunRequest) Result {
	t.Helper()
	results, err := e.Run(t.Context(), req)
	if err != nil || len(results) != 1 {
		t.Fatalf("results=%+v err=%v", results, err)
	}
	return results[0]
}

func TestResultCacheHitAndMiss(t *testing.T) {
	e, engine, offset := cachedExecutor(t)
	req := RunRequest{Dashboard: cacheDashboard()}
	first := runOne(t, e, req)
	if first.Status != StatusOK || first.Cached || first.ToMS != e.now().UnixMilli() {
		t.Fatalf("first=%+v", first)
	}
	calls := engine.calls.Load()
	// Younger than half the TTL, counted from the window's end: a hit.
	offset.Store(int64(4 * time.Second))
	second := runOne(t, e, req)
	if !second.Cached || engine.calls.Load() != calls || second.ToMS != first.ToMS {
		t.Fatalf("second=%+v calls=%d->%d", second, calls, engine.calls.Load())
	}
	// Unbucketed tables ignore viewport width.
	req.Widths = map[string]int{"by_service": 300}
	if r := runOne(t, e, req); !r.Cached || engine.calls.Load() != calls {
		t.Fatalf("table width fragmented the cache: %+v", r)
	}
	// At the TTL the entry is gone.
	req.Widths = nil
	calls = engine.calls.Load()
	offset.Store(int64(10 * time.Second))
	if r := runOne(t, e, req); r.Cached || engine.calls.Load() == calls || r.ToMS != e.now().UnixMilli() {
		t.Fatalf("an expired entry was served: %+v", r)
	}
	p := &req.Dashboard.Panels[0]
	p.Viz, p.Query.Bucket, p.Query.By = "timeseries", "auto", []string{"operation"}
	for _, tc := range []struct {
		width            int
		bucket, interval string
		hit              bool
	}{
		{640, "auto", "30s", false}, {800, "auto", "30s", true},
		{300, "auto", "1m", false}, {300, "30s", "30s", true},
	} {
		req.Widths = map[string]int{p.ID: tc.width}
		p.Query.Bucket = tc.bucket
		r := runOne(t, e, req)
		if r.Cached != tc.hit || r.Interval != tc.interval || r.Status != StatusOK {
			t.Errorf("width %d, bucket %s: cached=%v interval=%s status=%s", tc.width, tc.bucket, r.Cached, r.Interval, r.Status)
		}
	}
	// Both widths reach the same one-minute rollup floor.
	p.Query.By, p.Query.Bucket = []string{"service"}, "auto"
	for _, width := range []int{400, 800} {
		req.Widths[p.ID] = width
		r := runOne(t, e, req)
		if r.Cached != (width == 800) || r.Interval != "1m" {
			t.Fatalf("rollup width %d: %+v", width, r)
		}
	}
}

// Ages count from the end of the data window, not from when the run
// finished: a run that ended late is no fresher for it.
func TestResultCacheAgesFromTheWindowEnd(t *testing.T) {
	e, _, offset := cachedExecutor(t)
	start := e.now()
	value := 0
	load := func(stamp time.Time) (int, string) {
		t.Helper()
		v, outcome, err := loadCached(e, t.Context(), cacheKey{9}, stamp, func(context.Context) (int, int64, bool, error) {
			value++
			// The run finishes well after its window ended.
			offset.Add(int64(3 * time.Second))
			return value, 8, true, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		e.running.Wait()
		return v, outcome
	}
	if v, outcome := load(start); v != 1 || outcome != cacheMiss {
		t.Fatalf("v=%d outcome=%s", v, outcome)
	}
	// Three seconds after the window's end, though the run just finished.
	if v, outcome := load(e.now()); v != 1 || outcome != cacheHit {
		t.Fatalf("v=%d outcome=%s", v, outcome)
	}
	offset.Store(int64(5 * time.Second))
	if v, outcome := load(e.now()); v != 1 || outcome != cacheStale {
		t.Fatalf("at half the TTL: v=%d outcome=%s", v, outcome)
	}
	// An answer already older than the TTL when its run ends is not kept.
	e.cache.mu.Lock()
	e.cache.store(cacheKey{10}, 1, 8, start, start.Add(10*time.Second))
	_, kept := e.cache.entries[cacheKey{10}]
	e.cache.mu.Unlock()
	if kept {
		t.Fatal("an answer older than the TTL was stored")
	}
}

func TestResultCacheClampsFutureStamps(t *testing.T) {
	e, _, offset := cachedExecutor(t)
	start := e.now()
	future := start.Add(time.Hour)
	key := cacheKey{1}
	release := make(chan struct{})
	releaseRun := sync.OnceFunc(func() { close(release) })
	defer releaseRun()
	old := make(chan error, 1)
	go func() {
		_, _, err := loadCached(e, t.Context(), key, future, func(context.Context) (int, int64, bool, error) {
			<-release
			return 1, 8, true, nil
		})
		old <- err
	}()
	waitForFlight(t, e, key)
	offset.Store(int64(time.Second))
	fresh := make(chan error, 1)
	go func() {
		v, outcome, err := loadCached(e, WithoutCachedResults(t.Context()), key, e.now(), func(context.Context) (int, int64, bool, error) {
			return 2, 8, false, nil
		})
		if err == nil && (v != 2 || outcome != cacheMiss) {
			err = fmt.Errorf("no-cache read got %d with outcome %q, want fresh value 2", v, outcome)
		}
		fresh <- err
	}()
	waitForWaiters(t, e, key, 2)
	releaseRun()
	for _, done := range []<-chan error{old, fresh} {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	e.cache.mu.Lock()
	defer e.cache.mu.Unlock()
	e.cache.store(cacheKey{2}, 2, 8, future, start)
	for _, k := range []cacheKey{{1}, {2}} {
		if entry := e.cache.entries[k]; entry == nil || !entry.Value.(*cacheEntry).stamp.Equal(start) {
			t.Errorf("key %x: expected original query time %s", k, start)
		}
	}
}

func TestResultCacheCoalescesIdenticalSiblingsWithFullQueue(t *testing.T) {
	e, engine, _ := cachedExecutor(t)
	e.SetCacheTTL(0)
	e.admission = newReadAdmission(1, 0, 0)
	engine.release = make(chan struct{})
	release := sync.OnceFunc(func() { close(engine.release) })
	defer release()

	d := cacheDashboard()
	d.Panels[0].ID = "panel_a"
	sibling := d.Panels[0]
	sibling.ID = "panel_b"
	d.Panels = append(d.Panels, sibling)
	key, err := e.buildPanelCacheKey(&d.Panels[0], nil, d.Time, e.now(), nil, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	type answer struct {
		results []Result
		err     error
	}
	run := func() <-chan answer {
		done := make(chan answer, 1)
		go func() {
			results, err := e.Run(t.Context(), RunRequest{Dashboard: d})
			done <- answer{results, err}
		}()
		return done
	}
	first := run()
	waitForWaiters(t, e, key, 2)
	// The first refresh holds the only admission ticket. The second can
	// succeed only by joining both sibling results through availablePanels.
	second := run()
	waitForWaiters(t, e, key, 4)
	release()
	for _, done := range []<-chan answer{first, second} {
		a := <-done
		if a.err != nil || len(a.results) != 2 {
			t.Fatalf("results=%+v err=%v", a.results, a.err)
		}
		for i, id := range []string{"panel_a", "panel_b"} {
			if r := a.results[i]; r.ID != id || r.Status != StatusOK || r.Cached {
				t.Errorf("want live result for %s, got %+v", id, r)
			}
		}
	}
	if calls := engine.calls.Load(); calls != 1 {
		t.Errorf("identical siblings ran %d engine reads, want 1", calls)
	}
}

// Past half the TTL the last result is served stale while exactly one
// background run replaces it, instead of every viewer waiting for a cold run
// at once.
func TestResultCacheServesStaleWhileRevalidating(t *testing.T) {
	e, engine, offset := cachedExecutor(t)
	cfg, err := config.Load(config.LoadOptions{Environ: []string{"PITOT_AUTH_CODE_SECRET=" + strings.Repeat("x", 32)}})
	if err != nil {
		t.Fatal(err)
	}
	e.SetCacheTTL(cfg.QueryCacheTTL)
	req := RunRequest{Dashboard: cacheDashboard()}
	first := runOne(t, e, req)
	refresh := 30*time.Second + 10*time.Millisecond
	offset.Store(int64(refresh))
	calls := engine.calls.Load()
	engine.release = make(chan struct{})
	for range 3 {
		r := runOne(t, e, req)
		if !r.Cached || r.ToMS != first.ToMS {
			t.Fatalf("stale entry not served: %+v", r)
		}
	}
	e.cache.mu.Lock()
	flights := len(e.cache.flights)
	e.cache.mu.Unlock()
	if flights != 1 {
		t.Fatalf("%d refreshes for one stale entry", flights)
	}
	close(engine.release)
	e.running.Wait()
	if engine.calls.Load() != calls+1 {
		t.Fatalf("refresh read %d times", engine.calls.Load()-calls)
	}
	r := runOne(t, e, req)
	if !r.Cached || r.ToMS != first.ToMS+refresh.Milliseconds() {
		t.Fatalf("refreshed entry not served: %+v (first to %d)", r, first.ToMS)
	}
}

// The TTL limits stored results, not sharing queued or executing work.
func TestResultCacheCoalescesRunsPastTTL(t *testing.T) {
	for _, started := range []bool{false, true} {
		t.Run(fmt.Sprintf("started=%v", started), func(t *testing.T) {
			e, _, offset := cachedExecutor(t)
			key := cacheKey{44}
			release := make(chan struct{})
			defer close(release)
			entered := make(chan struct{})
			var calls atomic.Int64
			fn := func(ctx context.Context) (int, int64, bool, error) {
				if started {
					markStarted(ctx)
				}
				if calls.Add(1) == 1 {
					close(entered)
				}
				select {
				case <-release:
				case <-ctx.Done():
				}
				return 1, 8, true, nil
			}
			go func() { _, _, _ = loadCached(e, t.Context(), key, e.now(), fn) }()
			<-entered
			offset.Store(int64(11 * time.Second))
			caller, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
			defer cancel()
			_, outcome, err := loadCached(e, caller, key, e.now(), fn)
			if outcome != cacheCoalesced || !errors.Is(err, context.DeadlineExceeded) || calls.Load() != 1 {
				t.Fatalf("outcome=%s err=%v calls=%d; want one shared run", outcome, err, calls.Load())
			}
		})
	}
}

func TestResultCacheStaleRefreshPreservesInflightRun(t *testing.T) {
	e, _, offset := cachedExecutor(t)
	key := cacheKey{45}
	start := e.now()
	release := make(chan struct{})
	defer close(release)
	go func() {
		_, _, _ = loadCached(e, t.Context(), key, start, func(ctx context.Context) (int, int64, bool, error) {
			select {
			case <-release:
			case <-ctx.Done():
			}
			return 1, 8, true, nil
		})
	}()
	waitForFlight(t, e, key)
	// A stored entry may be as new as the outstanding run's window.
	e.cache.mu.Lock()
	flight := e.cache.flights[key]
	e.cache.store(key, 2, 8, start, start)
	e.cache.mu.Unlock()
	offset.Store(int64(7 * time.Second))
	for range 3 {
		v, outcome, err := loadCached(e, t.Context(), key, e.now(), func(context.Context) (int, int64, bool, error) {
			return 3, 8, true, nil
		})
		if err != nil || v != 2 || outcome != cacheStale {
			t.Fatalf("v=%d outcome=%s err=%v", v, outcome, err)
		}
		e.cache.mu.Lock()
		same := e.cache.flights[key] == flight
		e.cache.mu.Unlock()
		if !same {
			t.Fatal("stale refresh replaced the in-flight run")
		}
	}
}

// A no-cache caller reads no stored entry and joins only a run that started
// after it arrived; its fresh answer is stored for others.
func TestResultCacheNoCacheBypassesStoredResults(t *testing.T) {
	e, engine, offset := cachedExecutor(t)
	req := RunRequest{Dashboard: cacheDashboard()}
	first := runOne(t, e, req)
	offset.Store(int64(time.Second))
	calls := engine.calls.Load()
	results, err := e.Run(WithoutCachedResults(t.Context()), req)
	if err != nil || results[0].Cached || engine.calls.Load() == calls || results[0].ToMS != first.ToMS+1000 {
		t.Fatalf("no-cache served a stored result: %+v err=%v", results, err)
	}
	if r := runOne(t, e, req); !r.Cached || r.ToMS != first.ToMS+1000 {
		t.Fatalf("the no-cache answer was not stored: %+v", r)
	}

	start := e.now()
	release := make(chan struct{})
	releaseRun := sync.OnceFunc(func() { close(release) })
	defer releaseRun()
	go func() {
		_, _, _ = loadCached(e, t.Context(), cacheKey{5}, start, func(context.Context) (int, int64, bool, error) {
			<-release
			return 1, 8, true, nil
		})
	}()
	waitForFlight(t, e, cacheKey{5})
	bypass := WithoutCachedResults(t.Context())
	// Arrived before the run started: it may share it.
	earlier := make(chan string, 1)
	go func() {
		_, outcome, _ := loadCached(e, bypass, cacheKey{5}, start.Add(-time.Millisecond), func(context.Context) (int, int64, bool, error) {
			return 0, 0, false, errors.New("ran again")
		})
		earlier <- outcome
	}()
	waitForWaiters(t, e, cacheKey{5}, 2)
	// Arrived after it started: wait for it, then run fresh without overlap.
	fresh := make(chan int, 1)
	go func() {
		v, outcome, err := loadCached(e, bypass, cacheKey{5}, start.Add(time.Millisecond), func(context.Context) (int, int64, bool, error) {
			select {
			case <-release:
			default:
				t.Error("bypass started overlapping work")
			}
			return 2, 8, true, nil
		})
		if err != nil || outcome != cacheMiss {
			t.Errorf("outcome=%s err=%v", outcome, err)
		}
		fresh <- v
	}()
	waitForWaiters(t, e, cacheKey{5}, 3)
	releaseRun()
	if v := <-fresh; v != 2 {
		t.Fatalf("bypass got old value %d", v)
	}

	if outcome := <-earlier; outcome != cacheCoalesced {
		t.Fatalf("a no-cache caller did not join a newer run: %s", outcome)
	}
}

func waitForFlight(t *testing.T, e *Executor, key cacheKey) {
	t.Helper()
	waitForWaiters(t, e, key, 1)
}

func waitForWaiters(t *testing.T, e *Executor, key cacheKey, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		e.cache.mu.Lock()
		waiters := 0
		if f := e.cache.flights[key]; f != nil {
			waiters = f.waiters
		}
		e.cache.mu.Unlock()
		if waiters >= n {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d of %d callers joined", waiters, n)
		}
		time.Sleep(time.Millisecond)
	}
}

// A run that panics answers every caller with an error instead of taking the
// process down, and leaves nothing behind.
func TestResultCacheRecoversPanickingRuns(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	release := make(chan struct{})
	errs := make(chan error, 2)
	for range 2 {
		go func() {
			_, _, err := loadCached(e, t.Context(), cacheKey{6}, e.now(), func(context.Context) (int, int64, bool, error) {
				<-release
				panic("boom")
			})
			errs <- err
		}()
	}
	waitForWaiters(t, e, cacheKey{6}, 2)
	close(release)
	for range 2 {
		if err := <-errs; !errors.Is(err, errRunPanicked) {
			t.Fatalf("err=%v", err)
		}
	}
	e.running.Wait()
	e.cache.mu.Lock()
	flights, entries := len(e.cache.flights), len(e.cache.entries)
	e.cache.mu.Unlock()
	if flights != 0 || entries != 0 {
		t.Fatalf("flights=%d entries=%d", flights, entries)
	}
	if v, outcome, err := loadCached(e, t.Context(), cacheKey{6}, e.now(), func(context.Context) (int, int64, bool, error) {
		return 3, 8, true, nil
	}); err != nil || v != 3 || outcome != cacheMiss {
		t.Fatalf("v=%d outcome=%s err=%v", v, outcome, err)
	}

	traces := e.CachedTraces(panickingTraces{})
	if _, err := traces.Trace(t.Context(), observability.Scope{}, "abc", "", 10); !errors.Is(err, errRunPanicked) {
		t.Fatalf("trace err=%v", err)
	}
}

type panickingTraces struct{}

func (panickingTraces) Trace(context.Context, observability.Scope, string, string, int) (observability.Result[observability.TraceDetail], error) {
	panic("trace boom")
}

func TestResultCacheCoalescesConcurrentRequests(t *testing.T) {
	e, engine, _ := cachedExecutor(t)
	e.SetCacheTTL(0) // coalescing works without storing
	e.now = func() time.Time { return fixtureStart.Add(time.Hour) }
	engine.release = make(chan struct{})
	var wg sync.WaitGroup
	results := make([]Result, 5)
	for i := range results {
		// Each request decodes its own dashboard, as HTTP requests do.
		wg.Go(func() { results[i] = runOne(t, e, RunRequest{Dashboard: cacheDashboard()}) })
	}
	// Every request joins before the one run reads anything.
	deadline := time.Now().Add(5 * time.Second)
	for {
		e.cache.mu.Lock()
		waiters := 0
		for _, f := range e.cache.flights {
			waiters += f.waiters
		}
		e.cache.mu.Unlock()
		if waiters == len(results) || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(engine.release)
	wg.Wait()
	if n := engine.calls.Load(); n != 1 {
		t.Errorf("engine read %d times for five identical requests", n)
	}
	for _, r := range results {
		if r.Status != StatusOK || r.Cached {
			t.Errorf("result=%+v", r)
		}
	}
	if len(e.cache.entries) != 0 {
		t.Errorf("zero freshness stored %d entries", len(e.cache.entries))
	}
}

func TestResultCacheNeverStoresErrors(t *testing.T) {
	e, engine, _ := cachedExecutor(t)
	engine.fail.Store(true)
	req := RunRequest{Dashboard: cacheDashboard()}
	if r := runOne(t, e, req); r.Status != StatusError {
		t.Fatalf("result=%+v", r)
	}
	calls := engine.calls.Load()
	if r := runOne(t, e, req); r.Cached || engine.calls.Load() == calls {
		t.Fatalf("an error was cached: %+v", r)
	}
	if len(e.cache.entries) != 0 {
		t.Errorf("stored %d error entries", len(e.cache.entries))
	}
}

func TestResultCacheNeverStoresBusyResults(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	e.admission = newReadAdmission(1, 0, 0)
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	e.batchTimeout = 30 * time.Millisecond
	results, err := e.Run(t.Context(), RunRequest{Dashboard: cacheDashboard()})
	e.admission.release(metrics.ReadPanel)
	if !errors.Is(err, ErrBusy) || len(results) != 0 || len(e.cache.entries) != 0 {
		t.Fatalf("results=%+v err=%v entries=%d", results, err, len(e.cache.entries))
	}
}

// A run the executor cancels by closing is never stored, even when it
// produced a value.
func TestResultCacheNeverStoresCancelledRuns(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	_, _, err := loadCached(e, t.Context(), cacheKey{1}, e.now(), func(run context.Context) (int, int64, bool, error) {
		go e.Close()
		<-run.Done()
		return 42, 8, true, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(e.cache.entries) != 0 {
		t.Fatal("a cancelled run was stored")
	}
}

// A departing caller does not cancel a run others still await, and its
// result is stored for the next request.
func TestResultCacheOutlivesDepartingCallers(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	release := make(chan struct{})
	joined := make(chan struct{})
	fn := func(run context.Context) (int, int64, bool, error) {
		<-joined
		select {
		case <-release:
		case <-run.Done():
		}
		return 7, 8, true, nil
	}
	leaving, leave := context.WithCancel(t.Context())
	left := make(chan error, 1)
	go func() {
		_, _, err := loadCached(e, leaving, cacheKey{2}, e.now(), fn)
		left <- err
	}()
	stayed := make(chan int, 1)
	go func() {
		for {
			e.cache.mu.Lock()
			f := e.cache.flights[cacheKey{2}]
			e.cache.mu.Unlock()
			if f != nil {
				break
			}
			time.Sleep(time.Millisecond)
		}
		v, outcome, err := loadCached(e, t.Context(), cacheKey{2}, e.now(), fn)
		if err != nil || outcome != cacheCoalesced {
			t.Errorf("outcome=%s err=%v", outcome, err)
		}
		stayed <- v
	}()
	for {
		e.cache.mu.Lock()
		f := e.cache.flights[cacheKey{2}]
		waiters := 0
		if f != nil {
			waiters = f.waiters
		}
		e.cache.mu.Unlock()
		if waiters == 2 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	close(joined)
	leave()
	if err := <-left; !errors.Is(err, context.Canceled) {
		t.Fatalf("departing caller err=%v", err)
	}
	close(release)
	if v := <-stayed; v != 7 {
		t.Fatalf("remaining caller got %d", v)
	}
	if v, outcome, err := loadCached(e, t.Context(), cacheKey{2}, e.now(), func(context.Context) (int, int64, bool, error) {
		return 0, 0, false, errors.New("ran again")
	}); err != nil || v != 7 || outcome != cacheHit {
		t.Fatalf("v=%d outcome=%s err=%v", v, outcome, err)
	}

}

// A run whose result will be stored keeps going after every caller has left,
// so a slow cold panel still fills the cache, and the next request reads it.
func TestResultCacheAbandonedRunsCompleteAndAreReused(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	release := make(chan struct{})
	gone, leave := context.WithCancel(t.Context())
	left := make(chan error, 1)
	entered := make(chan struct{})
	go func() {
		_, _, err := loadCached(e, gone, cacheKey{3}, e.now(), func(run context.Context) (int, int64, bool, error) {
			markStarted(run) // the run holds a read slot
			close(entered)
			select {
			case <-release:
				return 5, 8, true, nil
			case <-run.Done():
				return 0, 0, false, run.Err()
			}
		})
		left <- err
	}()
	// Leave only once the run has started: a queued run is cancelled instead.
	<-entered
	leave()
	if err := <-left; !errors.Is(err, context.Canceled) {
		t.Fatalf("departed caller err=%v", err)
	}
	close(release)
	e.running.Wait()
	if v, outcome, err := loadCached(e, t.Context(), cacheKey{3}, e.now(), func(context.Context) (int, int64, bool, error) {
		return 0, 0, false, errors.New("ran again")
	}); err != nil || v != 5 || outcome != cacheHit {
		t.Fatalf("v=%d outcome=%s err=%v", v, outcome, err)
	}
}

// A cacheable run abandoned while still waiting for a read slot is
// cancelled: only a started run outlives its callers, so requests that leave
// cannot fill the queue with work nobody waits for.
func TestResultCacheCancelsAbandonedQueuedRuns(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	gone, leave := context.WithCancel(t.Context())
	cancelled := make(chan error, 1)
	go func() {
		_, _, _ = loadCached(e, gone, cacheKey{4}, e.now(), func(run context.Context) (int, int64, bool, error) {
			<-run.Done() // never gets a slot
			cancelled <- run.Err()
			return 0, 0, false, run.Err()
		})
	}()
	waitForFlight(t, e, cacheKey{4})
	leave()
	select {
	case err := <-cancelled:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("queued run ended with %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("an abandoned run kept its place in the queue")
	}
}

// Cancellation does not free a key until the canceled computation exits.
func TestResultCacheKeepsCancelledFlightUntilItExits(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	key := cacheKey{46}
	release := make(chan struct{})
	defer close(release)
	gone, leave := context.WithCancel(t.Context())
	left := make(chan struct{})
	cancelled := make(chan struct{})
	go func() {
		_, _, _ = loadCached(e, gone, key, e.now(), func(run context.Context) (int, int64, bool, error) {
			<-run.Done()
			close(cancelled)
			<-release // model a computation slow to honor cancellation
			return 0, 0, false, run.Err()
		})
		close(left)
	}()
	waitForFlight(t, e, key)
	leave()
	<-left
	<-cancelled
	caller, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	var calls atomic.Int64
	_, outcome, err := loadCached(e, caller, key, e.now(), func(context.Context) (int, int64, bool, error) {
		calls.Add(1)
		return 1, 8, true, nil
	})
	if outcome != cacheCoalesced || !errors.Is(err, context.DeadlineExceeded) || calls.Load() != 0 {
		t.Fatalf("outcome=%s err=%v calls=%d; canceled flight was duplicated", outcome, err, calls.Load())
	}
}

// A non-bypass caller that arrives while a cancelled flight is still
// registered must not adopt it: the cancelled run ends in context.Canceled,
// which would surface as a failed panel for a live caller. The newcomer waits
// for the dead run to clear and then runs its own, getting a real answer.
func TestResultCacheRejectsCancelledFlight(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	key := cacheKey{47}
	gone, leave := context.WithCancel(t.Context())
	release := make(chan struct{})
	cancelled := make(chan struct{})
	left := make(chan struct{})
	go func() {
		_, _, _ = loadCached(e, gone, key, e.now(), func(run context.Context) (int, int64, bool, error) {
			<-run.Done()
			close(cancelled)
			<-release // slow to honor cancellation
			return 0, 0, false, run.Err()
		})
		close(left)
	}()
	waitForFlight(t, e, key)
	leave() // the lone caller leaves, cancelling the flight
	<-left
	<-cancelled // the flight is cancelled but still registered
	result := make(chan error, 1)
	var calls atomic.Int64
	go func() {
		_, _, err := loadCached(e, t.Context(), key, e.now(), func(context.Context) (int, int64, bool, error) {
			calls.Add(1)
			return 1, 8, true, nil
		})
		result <- err
	}()
	waitForWaiters(t, e, key, 1)
	close(release) // the cancelled run returns context.Canceled
	if err := <-result; err != nil {
		t.Fatalf("a live caller adopted a cancelled flight: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("the newcomer did not run its own query: calls=%d", calls.Load())
	}
}

// A run nobody will read later, because the cache is off or only no-cache
// callers wait for it, is cancelled once its last caller leaves, and not
// stored.
func TestResultCacheCancelsAbandonedUncacheableRuns(t *testing.T) {
	for _, tc := range []struct {
		name   string
		ttl    time.Duration
		bypass bool
	}{{"disabled", 0, false}, {"no-cache", 10 * time.Second, true}} {
		t.Run(tc.name, func(t *testing.T) {
			e, _, _ := cachedExecutor(t)
			e.SetCacheTTL(tc.ttl)
			alone, cancel := context.WithCancel(t.Context())
			if tc.bypass {
				alone = WithoutCachedResults(alone)
			}
			cancelled := make(chan error, 1)
			go func() { time.Sleep(20 * time.Millisecond); cancel() }()
			_, _, _ = loadCached(e, alone, cacheKey{3}, e.now(), func(run context.Context) (int, int64, bool, error) {
				<-run.Done()
				cancelled <- run.Err()
				return 1, 8, true, nil
			})
			select {
			case err := <-cancelled:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("run ended with %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("a run kept going after its last caller left")
			}
			e.running.Wait()
			if _, ok := e.cache.entries[cacheKey{3}]; ok {
				t.Fatal("a run abandoned by every caller was stored")
			}
		})
	}
}

// limitBatchFrames truncates frames in place; a cached frame must survive it.
func TestResultCacheFramesAreCopiedOnUse(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	req := RunRequest{Dashboard: cacheDashboard()}
	var first Result
	if err := e.Stream(t.Context(), req, func(r Result) { first = r }); err != nil {
		t.Fatal(err)
	}
	if first.Frame == nil || first.Frame.Rows == 0 {
		t.Fatalf("first=%+v", first)
	}
	rows := first.Frame.Rows
	want := first.Frame.Values[0][0]
	first.Frame.Values[0][0] = "mutated"
	limitBatchFrames([]Result{{Frame: first.Frame}})
	first.Frame.Values[0] = first.Frame.Values[0][:0]
	first.Frame.Rows = 0
	second := runOne(t, e, req)
	if !second.Cached || second.Frame.Rows != rows || second.Frame.Values[0][0] != want {
		t.Fatalf("cached frame changed: %+v", second.Frame)
	}
}

// Fields marked keyed may contribute only their effective values: the selected
// panel, referenced variables, resolved interval, sparkline fields and window.
func TestPanelCacheKeyCoversRequest(t *testing.T) {
	for _, tc := range []struct {
		typ            reflect.Type
		keyed, unkeyed string
	}{
		{reflect.TypeFor[RunRequest](), "Dashboard Time Vars Widths Compare", "Panels"},
		{reflect.TypeFor[Dashboard](), "Time", "Version Name Description Annotations Variables Panels"},
		{reflect.TypeFor[Panel](), "Viz Query SQL Unit XUnit Reduce Better Options Time", "ID Title Description Width Height Grid Thresholds Min Max Click Drill Content"},
		{reflect.TypeFor[Spec](), "From Where Measures By Bucket Histogram Sort Limit", ""},
		{reflect.TypeFor[Histogram](), "Field Buckets", ""},
		{reflect.TypeFor[Options](), "Split Highlight Top Columns", "Style Scale Legend XScale YScale"},
		{reflect.TypeFor[ColumnFormat](), "Field Format", "Unit Variable"},
		{reflect.TypeFor[Time](), "Range From To Compare", "Refresh"},
		{reflect.TypeFor[TimeOverride](), "Range Shift", ""},
		{reflect.TypeFor[Value](), "All Values", ""},
		{reflect.TypeFor[panelCacheKey](), "Viz Unit XUnit Reduce Better SQL Query Bucketed Split Highlight Top Sparklines Window Interval Compare Vars", ""},
		{reflect.TypeFor[panelWindowKey](), "Fixed From To Span Shift", ""},
		{reflect.TypeFor[panelSQLKey](), "Statement BucketTemplate WindowColumns", ""},
		{reflect.TypeFor[panelCacheValue](), "All Values", ""},
	} {
		classified := append(strings.Fields(tc.keyed), strings.Fields(tc.unkeyed)...)
		var fields []string
		for i := range tc.typ.NumField() {
			fields = append(fields, tc.typ.Field(i).Name)
		}
		slices.Sort(fields)
		slices.Sort(classified)
		if !slices.Equal(fields, classified) {
			t.Errorf("%s fields %v, classified %v", tc.typ.Name(), fields, classified)
		}
	}

	var checkJSONFields func(reflect.Type)
	seen := map[reflect.Type]bool{reflect.TypeFor[time.Time](): true} // Encoded by time.Time.MarshalJSON.
	checkJSONFields = func(typ reflect.Type) {
		if seen[typ] {
			return
		}
		seen[typ] = true
		switch typ.Kind() {
		case reflect.Pointer, reflect.Slice, reflect.Array, reflect.Map:
			checkJSONFields(typ.Elem())
		case reflect.Struct:
			for field := range typ.Fields() {
				if !field.IsExported() || field.Tag.Get("json") == "-" {
					t.Errorf("%s.%s is omitted from the cache key JSON", typ.Name(), field.Name)
				}
				checkJSONFields(field.Type)
			}
		}
	}
	checkJSONFields(reflect.TypeFor[panelCacheKey]())
}

func TestPanelCacheDistinguishesBucketPresenceWithoutCheckedSpec(t *testing.T) {
	e := &Executor{maxWindow: time.Hour}
	window := Time{Range: "1h"}
	p := Panel{ID: "count", Viz: "stat", Reduce: "window", Query: &Spec{From: "spans", Measures: []string{"count()"}}}
	key := func() cacheKey {
		t.Helper()
		k, err := e.buildPanelCacheKey(&p, nil, window, fixtureStart, nil, 0, false)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	unbucketed := key()
	// Both forms resolve the same interval, but only the first permits
	// zeroCount to treat an empty ungrouped count as a real zero.
	p.Query.Bucket = "auto"
	if key() == unbucketed {
		t.Fatal("bucketed and unbucketed counts share a key")
	}
}

// A shared hit proves the public request produced the same key. Rerun the
// second request at the same instant to independently check its entire result.
func TestPanelCacheDisplayEditsShareIdenticalResults(t *testing.T) {
	e, engine, _ := cachedExecutor(t)
	for _, viz := range []string{"table", "scatter", "timeseries"} {
		t.Run(viz, func(t *testing.T) {
			req := RunRequest{Dashboard: cacheDashboard()}
			p := &req.Dashboard.Panels[0]
			p.Viz = viz
			p.Query.By = []string{"operation"}
			// Operations have equal counts but distinct mean durations. Give the
			// uncached table a deterministic order for the full-frame comparison.
			p.Query.Measures = []string{"avg(duration_ms)"}
			if viz == "scatter" {
				p.Query.Measures = []string{"count()", "avg(duration_ms)"}
			}
			req.Widths = map[string]int{p.ID: 640}
			first := runOne(t, e, req)
			if first.Status != StatusOK || first.Cached || first.Frame.Rows == 0 {
				t.Fatalf("initial result: %+v", first)
			}

			d := &req.Dashboard
			d.Version, d.Name, d.Description = 1, "Second dashboard", "New description"
			d.Variables = []Variable{{Name: "unused", Kind: "custom", Options: []string{"one", "two"}}}
			d.Annotations = &Annotations{Deploys: new(false), Anomalies: new(false)}
			d.Time.Refresh = "5m"
			if viz == "table" {
				d.Time.Compare = "previous_period"
			}
			d.Time.Range, p.Time = "24h", &TimeOverride{Range: "1h"}
			p.ID, p.Title, p.Description = "copy", "Copy $unused", "Help text"
			p.Width, p.Height, p.Grid = 6, "l", &Grid{X: 1, Y: 1, W: 6, H: 3}
			p.Thresholds = []Threshold{{Value: 5, Status: "warn"}}
			p.Min, p.Max = new(0.0), new(10.0)
			p.Click, p.Drill, p.Content = &Click{SetVariable: "unused"}, "traces", "Display text"
			p.Options = &Options{Top: p.Top(), Scale: "log", Legend: "hidden"}
			switch viz {
			case "table":
				p.Options.Columns = []ColumnFormat{{Field: "operation", Format: "service_link", Variable: "unused", Unit: "count"}}
			case "scatter":
				p.Options.XScale, p.Options.YScale = "log", "linear"
			case "timeseries":
				p.Options.Style = "area"
				p.Query.Bucket = "30s"
			}
			req.Panels, req.Widths = []string{p.ID}, map[string]int{p.ID: 800}
			req.Vars = map[string]Value{"unused": {Values: []string{"two"}}}
			d.Panels = append(d.Panels, Panel{ID: "note", Title: "Notes", Viz: "text", Content: "New sibling"})
			calls := engine.calls.Load()
			hit := runOne(t, e, req)
			if !hit.Cached || hit.ID != "copy" || engine.calls.Load() != calls {
				t.Fatalf("shared result: %+v, reads %d -> %d", hit, calls, engine.calls.Load())
			}
			fresh, err := e.Run(WithoutCachedResults(t.Context()), req)
			if err != nil || len(fresh) != 1 || fresh[0].Cached || engine.calls.Load() == calls {
				t.Fatalf("uncached results=%+v err=%v", fresh, err)
			}
			first.ID, first.ElapsedMS = "copy", 0
			hit.Cached, hit.ElapsedMS, fresh[0].ElapsedMS = false, 0, 0
			if !reflect.DeepEqual(first, fresh[0]) || !reflect.DeepEqual(hit, fresh[0]) {
				t.Fatalf("display edit changed the result: original=%+v hit=%+v uncached=%+v", first, hit, fresh[0])
			}
		})
	}
}

func TestPanelCacheResultFieldsAndWindow(t *testing.T) {
	e := &Executor{maxWindow: time.Hour}
	now := fixtureStart.Add(time.Hour + 123*time.Nanosecond)
	checked := &Checked{}
	p := cacheDashboard().Panels[0]
	base := Time{Range: "1h"}
	key := func(p Panel, window Time, compare bool) cacheKey {
		t.Helper()
		k, err := e.buildPanelCacheKey(&p, checked, window, now, nil, 640, compare)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	original := key(p, base, false)
	for _, edit := range []struct {
		name   string
		change func(*Panel)
	}{
		{"viz", func(p *Panel) { p.Viz = "bar" }},
		{"query", func(p *Panel) { p.Query = &Spec{From: "logs"} }},
		{"sql", func(p *Panel) { p.SQL = "SELECT 1" }},
		{"unit", func(p *Panel) { p.Unit = "ms" }},
		{"x_unit", func(p *Panel) { p.XUnit = "s" }},
		{"reduce", func(p *Panel) { p.Reduce = "last" }},
		{"better", func(p *Panel) { p.Better = "lower" }},
		{"split", func(p *Panel) { p.Options.Split = "deploy" }},
		{"highlight", func(p *Panel) { p.Options.Highlight = "warning" }},
		{"top", func(p *Panel) { p.Options.Top = 3 }},
		{"sparkline", func(p *Panel) { p.Options.Columns = []ColumnFormat{{Field: "count", Format: "sparkline"}} }},
		{"shift", func(p *Panel) { p.Time = &TimeOverride{Shift: "1d"} }},
		{"range", func(p *Panel) { p.Time = &TimeOverride{Range: "5m"} }},
	} {
		other := p
		other.Options = &Options{}
		edit.change(&other)
		if key(other, base, false) == original {
			t.Errorf("%s edit shared original key", edit.name)
		}
	}
	from := now.Add(-time.Hour)
	fixed := Time{From: &from, To: &now}
	if key(p, fixed, false) == original {
		t.Error("fixed window shared a sliding key")
	}
	if key(p, Time{Range: "24h"}, false) != original {
		t.Error("retention-capped relative window missed")
	}
	earlier := now.Add(-24 * time.Hour)
	if key(p, Time{From: &earlier, To: &now}, false) != key(p, fixed, false) {
		t.Error("retention-capped fixed window missed")
	}
	later := now.Add(time.Nanosecond)
	if key(p, Time{From: &from, To: &later}, false) == key(p, fixed, false) {
		t.Error("different fixed nanosecond bounds collided")
	}
	for viz := range vizSpecs {
		p.Viz = viz
		if got := key(p, base, true) != key(p, base, false); got != (viz == "timeseries" || viz == "stat") {
			t.Errorf("%s compare affected key=%v", viz, got)
		}
	}
	p.Viz = "table"
	a, b := ColumnFormat{Field: "a", Format: "sparkline"}, ColumnFormat{Field: "b", Format: "sparkline"}
	p.Options = &Options{Columns: []ColumnFormat{a, b}}
	trends := key(p, base, false)
	p.Options.Columns = []ColumnFormat{b, a, b}
	if key(p, base, false) != trends {
		t.Error("equivalent sparkline sets missed")
	}
}

func TestPanelCacheIntervalFloorsUseEffectiveFilters(t *testing.T) {
	e := &Executor{maxWindow: time.Hour}
	p := Panel{ID: "rate", Viz: "timeseries", Query: &Spec{From: "spans", Measures: []string{"count()"}, Bucket: "auto"}}
	checked := &Checked{
		Measures: map[string][]Measure{p.ID: {{Func: "count"}}},
		Filters:  map[string][]Filter{p.ID: {{Columns: []string{"operation"}, Params: []string{"op"}}}},
	}
	for _, tc := range []struct {
		source string
		op     Value
		want   time.Duration
	}{
		{"spans", Value{All: true}, time.Minute},
		{"spans", Value{Values: []string{AllValue}}, 30 * time.Second},
		{"metrics", Value{Values: []string{"get"}}, time.Minute},
	} {
		p.Query.From = tc.source
		vars := map[string]Value{"op": tc.op}
		key := func(width int) cacheKey {
			t.Helper()
			k, err := e.buildPanelCacheKey(&p, checked, Time{Range: "1h"}, fixtureStart, vars, width, false)
			if err != nil {
				t.Fatal(err)
			}
			return k
		}
		if got := resolvePanelInterval(&p, checked, time.Hour, 800, vars); got != tc.want {
			t.Errorf("%s op=%+v: interval=%s want %s", tc.source, tc.op, got, tc.want)
		}
		if shared := key(400) == key(800); shared != (tc.want == time.Minute) {
			t.Errorf("%s op=%+v: shared=%v", tc.source, tc.op, shared)
		}
	}
}

func TestPanelCacheReferencedVariables(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	d := shopDashboard()
	d.Variables = append(d.Variables,
		Variable{Name: "op", Kind: "query", From: "spans", Field: "operation", Where: []string{"attributes['http.route'] = $route"}, IncludeAll: true},
		Variable{Name: "unused", Kind: "text"})
	sql := "SELECT service FROM spans WHERE $__window(start_time) AND (service = $service OR operation = $op OR operation = $op) AND service <> '$unused'"
	d.Panels = []Panel{
		{ID: "structured", Title: "Operations", Viz: "table", Query: &Spec{From: "spans", Where: []string{"operation = $op"}, Measures: []string{"count()"}}},
		{ID: "sql", Title: "Services", Viz: "table", SQL: sql},
	}
	Normalize(&d)
	for range 2 { // The second Check must restore SQL metadata from the panel memo.
		checked, problems, err := e.Check(t.Context(), &d)
		if err != nil || len(problems) > 0 || !slices.Equal(checked.SQLParams["sql"], []string{"op", "service"}) {
			t.Fatalf("checked=%+v problems=%v err=%v", checked, problems, err)
		}
		for _, p := range d.Panels {
			vars := map[string]Value{}
			for _, name := range []string{"service", "route", "op", "unused"} {
				vars[name] = Value{Values: []string{"one"}}
			}
			key := func() cacheKey {
				t.Helper()
				k, err := e.buildPanelCacheKey(&p, checked, d.Time, e.now(), vars, 640, false)
				if err != nil {
					t.Fatal(err)
				}
				return k
			}
			original := key()
			for name, old := range vars {
				vars[name] = Value{Values: []string{"two"}}
				if got := key() != original; got != (name != "unused") {
					t.Errorf("%s: changing $%s affected key=%v", p.ID, name, got)
				}
				vars[name] = old
			}
			vars["op"] = Value{All: true}
			all := key()
			vars["op"] = Value{Values: []string{AllValue}}
			if all == original || all == key() {
				t.Errorf("%s: All collides with a bound string", p.ID)
			}
		}
	}
}

func TestPanelCacheSQLIdentity(t *testing.T) {
	e, _, offset := cachedExecutor(t)
	offset.Store(int64(1234*time.Millisecond + time.Nanosecond))
	req := RunRequest{Dashboard: cacheDashboard()}
	p := &req.Dashboard.Panels[0]
	p.Query = nil
	p.SQL = "SELECT $__bucket(start_time) AS t FROM spans WHERE $__window(start_time) ORDER BY 1"
	dynamic := runOne(t, e, req)
	if dynamic.ToMS != e.now().UnixMilli() || dynamic.FromMS != e.now().Add(-time.Hour).UnixMilli() {
		t.Fatalf("bucketed SQL window was rounded: %+v", dynamic)
	}
	p.SQL = strings.Replace(p.SQL, "SELECT ", "select /* dynamic */ ", 1)
	if r := runOne(t, e, req); !r.Cached || r.SQL != dynamic.SQL {
		t.Fatalf("canonical bucket macro missed: %+v", r)
	}
	p.SQL = "SELECT time_bucket(INTERVAL '60 seconds', start_time::TIMESTAMP_NS) AS t FROM spans WHERE $__window(start_time) ORDER BY 1"
	fixed := runOne(t, e, req)
	if dynamic.Status != StatusOK || fixed.Status != StatusOK || fixed.Cached || dynamic.SQL == fixed.SQL {
		t.Fatalf("dynamic=%+v fixed=%+v", dynamic, fixed)
	}
	p.SQL = strings.Replace(p.SQL, "SELECT ", "select  /* edited */ ", 1)
	if r := runOne(t, e, req); !r.Cached || r.SQL != fixed.SQL {
		t.Fatalf("canonical SQL missed: %+v", r)
	}
}

func TestResultCacheServesExemplars(t *testing.T) {
	e, engine, _ := cachedExecutor(t)
	req := ExemplarRequest{Dashboard: shopDashboard(), PanelID: "by_route", From: fixtureStart.Add(30 * time.Minute), To: fixtureStart.Add(31 * time.Minute), Dimensions: map[string]string{"attributes['http.route']": "/cart"}}
	first, err := e.Exemplars(t.Context(), req)
	if err != nil || len(first.Traces) != 1 {
		t.Fatalf("first=%+v err=%v", first, err)
	}
	calls := engine.calls.Load()
	req.Dashboard = shopDashboard()
	second, err := e.Exemplars(t.Context(), req)
	if err != nil || len(second.Traces) != 1 || engine.calls.Load() != calls {
		t.Fatalf("second=%+v err=%v calls=%d->%d", second, err, calls, engine.calls.Load())
	}
}

type fakeTraces struct {
	calls atomic.Int64
	err   error
}

func (f *fakeTraces) Trace(context.Context, observability.Scope, string, string, int) (observability.Result[observability.TraceDetail], error) {
	f.calls.Add(1)
	return observability.Result[observability.TraceDetail]{Data: observability.TraceDetail{TraceID: "abc"}}, f.err
}

func TestResultCacheServesTraceDetail(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	reader := &fakeTraces{}
	traces := e.CachedTraces(reader)
	scope := observability.Scope{Namespace: "default", Start: fixtureStart, End: fixtureStart.Add(time.Hour)}
	for range 2 {
		if out, err := traces.Trace(t.Context(), scope, "abc", "", 200); err != nil || out.Data.TraceID != "abc" {
			t.Fatalf("out=%+v err=%v", out, err)
		}
	}
	if reader.calls.Load() != 1 {
		t.Fatalf("read %d times", reader.calls.Load())
	}
	if _, err := traces.Trace(t.Context(), scope, "abc", "", 100); err != nil || reader.calls.Load() != 2 {
		t.Fatalf("another limit shared the entry: err=%v calls=%d", err, reader.calls.Load())
	}
	reader.err = errors.New("boom")
	for range 2 {
		if _, err := traces.Trace(t.Context(), scope, "def", "", 200); err == nil {
			t.Fatal("error swallowed")
		}
	}
	if reader.calls.Load() != 4 {
		t.Fatalf("an error was cached: %d reads", reader.calls.Load())
	}
}

// subReadEngine fails or holds the reads fail and hold pick, by statement
// text and by how often that text has run.
type subReadEngine struct {
	Engine
	mu   sync.Mutex
	seen map[string]int
	fail func(text string, seen int) bool
	hold func(text string) bool
}

func (s *subReadEngine) QueryContext(ctx context.Context, text string, args ...any) (queryrows.Rows, error) {
	s.mu.Lock()
	if s.seen == nil {
		s.seen = map[string]int{}
	}
	s.seen[text]++
	n := s.seen[text]
	s.mu.Unlock()
	if s.fail != nil && s.fail(text, n) {
		return nil, errors.New("sub-read failed")
	}
	if s.hold != nil && s.hold(text) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return s.Engine.QueryContext(ctx, text, args...)
}

// A result missing part of what it would show is answered but never cached,
// whichever sub-read failed, was skipped or ran out of time.
func TestResultCacheNeverStoresPartialResults(t *testing.T) {
	compare := true
	trends := shopDashboard()
	trends.Panels = trends.Panels[2:3]
	trends.Panels[0].Viz = "table"
	trends.Panels[0].Options = &Options{Columns: []ColumnFormat{{Field: "count", Format: "sparkline"}}}
	annotated := shopDashboard()
	annotated.Panels = annotated.Panels[:1]
	quiet := shopDashboard()
	quiet.Panels = []Panel{{ID: "none", Title: "None", Viz: "stat", Query: &Spec{From: "spans", Where: []string{"service = 'nowhere'"}, Measures: []string{"count()"}}}}
	for _, tc := range []struct {
		name   string
		req    RunRequest
		engine func(Engine) Engine
		check  func(Result) bool
	}{
		{"previous period", RunRequest{Dashboard: shopDashboard(), Panels: []string{"requests"}, Compare: &compare},
			// The previous period reruns the panel's statement.
			func(e Engine) Engine {
				return &subReadEngine{Engine: e, fail: func(_ string, n int) bool { return n == 2 }}
			},
			func(r Result) bool { return r.Previous == nil }},
		{"annotations", RunRequest{Dashboard: annotated},
			func(e Engine) Engine { return &annotationQueryFailure{Engine: e} },
			func(r Result) bool { return r.AnnotationError != "" }},
		{"table trends", RunRequest{Dashboard: trends},
			func(e Engine) Engine { return failingTableTrendEngine{e} },
			func(r Result) bool { return r.Frame.Note == "Table trends unavailable." }},
		{"diagnosis timeout", RunRequest{Dashboard: quiet},
			func(e Engine) Engine {
				return &subReadEngine{Engine: e, hold: func(text string) bool {
					return strings.HasPrefix(text, "SELECT count(*)") || strings.HasPrefix(text, "SELECT coalesce(sum(spans)")
				}}
			},
			func(r Result) bool { return r.Diagnosis != "" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, _, _ := cachedExecutor(t)
			e.engine = tc.engine(e.engine)
			e.timeout = 300 * time.Millisecond
			r := runOne(t, e, tc.req)
			if r.Status != StatusOK && r.Status != StatusEmpty || !r.partial || !tc.check(r) {
				t.Fatalf("result=%+v partial=%v", r, r.partial)
			}
			if len(e.cache.entries) != 0 {
				t.Fatal("a partial result was stored")
			}
		})
	}

	t.Run("metric unit", func(t *testing.T) {
		e, db := metricFixture(t)
		e.SetCacheTTL(10 * time.Second)
		at := fixtureStart.Add(30 * time.Minute).UnixNano()
		insertMetrics(t, db, telemetry.Metric{ServiceName: "ad", Name: "jvm.memory.used", Unit: "By", Type: "gauge", TimeUnixNanos: at, Value: 1, IngestedAt: at})
		e.engine = &subReadEngine{Engine: e.engine, fail: func(text string, _ int) bool { return strings.HasPrefix(text, "SELECT DISTINCT coalesce(unit,'')") }}
		r := runMetricPanel(t, e, Panel{Viz: "stat", Query: &Spec{From: "metrics", Where: []string{"name = 'jvm.memory.used'"}, Measures: []string{"last(value)"}}}, fixtureStart, fixtureStart.Add(time.Hour))
		if r.Status != StatusOK || !r.partial || r.Frame.Columns[len(r.Frame.Columns)-1].Unit != "" {
			t.Fatalf("result=%+v partial=%v", r, r.partial)
		}
		if len(e.cache.entries) != 0 {
			t.Fatal("a result without its unit was stored")
		}
	})

	// The same panels complete are stored.
	e, _, _ := cachedExecutor(t)
	runOne(t, e, RunRequest{Dashboard: shopDashboard(), Panels: []string{"requests"}, Compare: &compare})
	if len(e.cache.entries) != 1 {
		t.Fatalf("a complete result was not stored: %d entries", len(e.cache.entries))
	}
}

func TestCachedAndTextRefreshSkipsUnreferencedVariablesWhenPoolIsFull(t *testing.T) {
	e, _, _ := cachedExecutor(t)
	e.admission = newReadAdmission(1, 0, 0)
	e.admission.bounds[interactiveClass] = 0
	d := cacheDashboard()
	d.Variables = []Variable{{Name: "svc", Kind: "query", From: "spans", Field: "service"}}
	d.Panels = append(d.Panels,
		Panel{ID: "unused", Title: "Filtered", Viz: "stat", Query: &Spec{From: "spans", Where: []string{"service = $svc"}, Measures: []string{"count()"}}},
		Panel{ID: "note", Title: "Note", Viz: "text", Content: "Hello"},
	)
	req := RunRequest{Dashboard: d, Panels: []string{d.Panels[0].ID}}
	if r := runOne(t, e, req); r.Status != StatusOK {
		t.Fatal(r)
	}
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	defer e.admission.release(metrics.ReadPanel)
	labels := map[string]string{"path": "panel", "status": "rejected"}
	before := readAdmissionMetric(t, "requests_total", labels)
	req.Panels = append(req.Panels, "note")
	got, err := e.Run(t.Context(), req)
	if err != nil || len(got) != 2 || !got[0].Cached || got[1].Status != StatusOK {
		t.Fatalf("cached refresh: %+v, %v", got, err)
	}
	if e.InteractiveRefusals() != 0 || readAdmissionMetric(t, "requests_total", labels) != before {
		t.Fatal("cached refresh recorded a rejection")
	}
	req.Panels = []string{"unused"}
	if _, err := e.Run(t.Context(), req); !errors.Is(err, ErrBusy) || e.InteractiveRefusals() != 1 {
		t.Fatalf("referenced option query: %v, refusals=%d", err, e.InteractiveRefusals())
	}
}

func TestSelectedPanelResolvesTransitiveQueryVariables(t *testing.T) {
	e := newFixtureExecutor(t)
	defer e.Close()
	d := shopDashboard()
	d.Variables[0].Default = ""
	d.Variables[1].Default = ""
	d.Variables[1].IncludeAll = false
	d.Variables = append(d.Variables, Variable{Name: "unused", Kind: "query", From: "logs", Field: "service"})
	d.Panels[0].Query.Where = []string{"attributes['http.route'] = $route"}
	labels := map[string]string{"path": "variables", "status": "admitted"}
	before := readAdmissionMetric(t, "requests_total", labels)
	r := runOne(t, e, RunRequest{Dashboard: d, Panels: []string{d.Panels[0].ID}})
	if r.Status != StatusOK || readAdmissionMetric(t, "requests_total", labels)-before != 2 {
		t.Fatalf("expected the route and its service dependency, result=%+v", r)
	}
}
