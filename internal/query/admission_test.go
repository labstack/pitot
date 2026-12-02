package query

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/labstack/pitot/internal/config"
	"github.com/labstack/pitot/internal/metrics"
	"github.com/labstack/pitot/internal/observability"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/prometheus/client_golang/prometheus"
)

type pooledEngine struct {
	Engine
	pool int
}

func (p pooledEngine) ReadConnections() int { return p.pool }

// Panels leave two read connections to annotations, trace detail, exemplars
// and readiness once the pool can spare them.
func TestPanelSlotsReserveTwoConnections(t *testing.T) {
	for pool, want := range map[int]struct{ slots, reserved, queue int }{
		1: {1, 0, 4}, 2: {2, 1, 4}, 3: {3, 1, 9}, 4: {2, 1, 4}, 8: {6, 1, 8}, 10: {8, 1, 7}, 12: {10, 1, 6}, 16: {14, 2, 4},
	} {
		slots, reserved, queue := config.QueryAdmission(pool)
		if slots != want.slots || reserved != want.reserved || queue != want.queue {
			t.Errorf("pool %d: slots=%d reserved=%d queue=%d, want %+v", pool, slots, reserved, queue, want)
		}
	}
	e := NewExecutor(pooledEngine{pool: 8}, 30)
	defer e.Close()
	for range 5 {
		if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
			t.Fatal(err)
		}
	}
	if e.admission.tryShared() {
		t.Error("panels took reserved slot")
	}

	if e.admission.bounds[panelClass] != 8 {
		t.Errorf("queue bound %d, want 8", e.admission.bounds[panelClass])
	}
}

// Past the queue bound a panel is refused at once instead of waiting out the
// batch deadline, and a request whose every panel is refused is ErrBusy.
func TestPanelsAreRefusedAtTheQueueBound(t *testing.T) {
	e := newFixtureExecutor(t)
	defer e.Close()
	e.admission = newReadAdmission(1, 0, 8)
	e.admission.bounds[panelClass] = 1
	e.admission.bounds[interactiveClass] = 1
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	queued := make(chan []Result, 1)
	go func() {
		results, _ := e.Run(t.Context(), RunRequest{Dashboard: cacheDashboard()})
		queued <- results
	}()
	deadline := time.Now().Add(5 * time.Second)
	for e.admission.waiting() < 1 {
		if time.Now().After(deadline) {
			t.Fatal("the first panel never queued")
		}
		time.Sleep(time.Millisecond)
	}
	other := cacheDashboard()
	other.Panels[0].ID = "other"
	other.Panels = append(other.Panels, Panel{ID: "third", Title: "Third", Viz: "table", Query: &Spec{From: "spans", Measures: []string{"count()"}}})
	labels := map[string]string{"path": "panel", "status": "rejected"}
	before := readAdmissionMetric(t, "requests_total", labels)
	started := time.Now()
	_, err := e.Run(t.Context(), RunRequest{Dashboard: other})
	if !errors.Is(err, ErrBusy) || time.Since(started) > time.Second {
		t.Fatalf("err=%v after %s", err, time.Since(started))
	}
	if got := readAdmissionMetric(t, "requests_total", labels) - before; got != 1 {
		t.Errorf("upfront panel rejections = %v, want 1", got)
	}
	// Even a text panel cannot turn a refused refresh into partial success.
	with := other
	with.Panels = append(append([]Panel(nil), other.Panels...), Panel{ID: "note", Title: "Note", Viz: "text", Content: "hi"})
	results, err := e.Run(t.Context(), RunRequest{Dashboard: with})
	if !errors.Is(err, ErrBusy) || len(results) != 0 {
		t.Errorf("results=%+v err=%v", results, err)
	}
	e.admission.release(metrics.ReadPanel)
	if r := <-queued; len(r) != 1 || r[0].Status != StatusOK {
		t.Fatalf("queued panel=%+v", r)
	}
	if PresentError(ErrBusy, ReadError) != BusyMessage {
		t.Error("busy is presented as a generic read failure")
	}
}

// Exemplars and trace detail wait in the same line as panels: past the
// queue bound, or past the batch deadline, they are busy instead of holding
// the engine.
func TestExemplarsAndTracesShareAdmission(t *testing.T) {
	e := newFixtureExecutor(t)
	defer e.Close()
	e.SetCacheTTL(10 * time.Second)
	e.admission = newReadAdmission(1, 0, 8)
	e.admission.bounds[panelClass] = 0
	e.admission.bounds[interactiveClass] = 0
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	req := ExemplarRequest{Dashboard: shopDashboard(), PanelID: "by_route", From: fixtureStart.Add(30 * time.Minute), To: fixtureStart.Add(31 * time.Minute), Dimensions: map[string]string{"attributes['http.route']": "/cart"}}
	if _, err := e.Exemplars(t.Context(), req); !errors.Is(err, ErrBusy) {
		t.Fatalf("exemplars err=%v", err)
	}
	reader := &fakeTraces{}
	traces := e.CachedTraces(reader)
	if _, err := traces.Trace(t.Context(), observability.Scope{}, "abc", "", 10); !errors.Is(err, ErrBusy) || reader.calls.Load() != 0 {
		t.Fatalf("trace err=%v reads=%d", err, reader.calls.Load())
	}
	// Queued, a read waits no longer than the batch deadline.
	e.admission.bounds[panelClass] = 1
	e.admission.bounds[interactiveClass] = 1
	e.batchTimeout = 30 * time.Millisecond
	if _, err := traces.Trace(t.Context(), observability.Scope{}, "def", "", 10); !errors.Is(err, ErrBusy) {
		t.Fatalf("queued trace err=%v", err)
	}
	if got := e.InteractiveRefusals(); got != 3 {
		t.Fatalf("interactive refusals=%d want 3", got)
	}
	if len(e.cache.entries) != 0 {
		t.Fatal("a busy answer was stored")
	}
	e.admission.release(metrics.ReadPanel)
	if out, err := e.Exemplars(t.Context(), req); err != nil || len(out.Traces) != 1 {
		t.Fatalf("admitted exemplars=%+v err=%v", out, err)
	}
	if !e.admission.tryShared() {
		t.Fatal("an exemplar run kept its slot")
	}
}

func TestExecutorPressureTracksWaitersAndCapacity(t *testing.T) {
	e := NewExecutor(pooledEngine{pool: 2}, 30)
	defer e.Close()
	if e.Pressure() {
		t.Fatal("idle executor under pressure")
	}
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	if !e.Pressure() {
		t.Fatal("full shared executor reported no pressure")
	}
	e.admission.release(metrics.ReadPanel)
	if e.Pressure() {
		t.Fatal("pressure did not clear")
	}
}

func TestInteractiveReadsAreAdmittedAheadOfPanels(t *testing.T) {
	a := newReadAdmission(6, 1, 48)
	for range 5 {
		if err := a.acquire(t.Context(), metrics.ReadPanel); err != nil {
			t.Fatal(err)
		}
	}
	panels := make(chan struct{}, 48)
	for range 48 {
		go func() {
			if err := a.acquire(t.Context(), metrics.ReadPanel); err == nil {
				panels <- struct{}{}
			}
		}()
	}
	waitForReadWaiters(t, a, 48)
	if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
		t.Fatal(err)
	}
	interactive := make(chan struct{})
	go func() {
		if err := a.acquire(t.Context(), metrics.ReadObservability); err == nil {
			close(interactive)
		}
	}()
	waitForReadWaiters(t, a, 49)
	a.release(metrics.ReadPanel)
	select {
	case <-interactive:
	case <-time.After(time.Second):
		t.Fatal("interactive read queued behind panels")
	}
	select {
	case <-panels:
		t.Fatal("panel woke before interactive waiter")
	default:
	}
	a.release(metrics.ReadObservability)
	a.release(metrics.ReadObservability)
	for range 4 {
		a.release(metrics.ReadPanel)
	}
	for range 48 {
		<-panels
		a.release(metrics.ReadPanel)
	}
}

func waitForReadWaiters(t *testing.T, a *readAdmission, n int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for a.waiting() != n {
		if time.Now().After(deadline) {
			t.Fatalf("waiters=%d want=%d", a.waiting(), n)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestPanelsNeverTakeTheReservedSlot(t *testing.T) {
	a := newReadAdmission(6, 1, 0)
	for range 5 {
		if err := a.acquire(t.Context(), metrics.ReadPanel); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.acquire(t.Context(), metrics.ReadPanel); !errors.Is(err, errQueueFull) {
		t.Fatal(err)
	}
	if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
		t.Fatal(err)
	}
}

func TestInteractiveQueueBoundRefusesFloods(t *testing.T) {
	a := newReadAdmission(2, 1, 16)
	for range 2 {
		if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 4)
	for range 4 {
		go func() { done <- a.acquire(ctx, metrics.ReadObservability) }()
	}
	waitForReadWaiters(t, a, 4)
	if err := a.acquire(t.Context(), metrics.ReadObservability); !errors.Is(err, errQueueFull) {
		t.Fatal(err)
	}
	cancel()
	for range 4 {
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	}
	if a.waiting() != 0 {
		t.Fatal("canceled waiters leaked")
	}
	for range 2 {
		a.release(metrics.ReadObservability)
	}
	if !a.tryShared() {
		t.Fatal("cancellation leaked capacity")
	}
}

func TestCallerDeadlineDoesNotSignalInteractivePressure(t *testing.T) {
	e := newFixtureExecutor(t)
	defer e.Close()
	e.admission = newReadAdmission(1, 0, 8)
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	defer e.admission.release(metrics.ReadPanel)
	ctx, cancel := context.WithTimeout(t.Context(), time.Millisecond)
	defer cancel()
	if _, err := e.admitInteractive(ctx, metrics.ReadExemplars, e.batchTimeout); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if got := e.InteractiveRefusals(); got != 0 {
		t.Fatalf("caller deadline signaled %d refusals", got)
	}
	// Entering with an expired context, even one carrying a slot, makes no attempt.
	labels := map[string]string{"path": "exemplars", "status": "canceled"}
	before := readAdmissionMetric(t, "requests_total", labels)
	for _, expired := range []context.Context{ctx, e.withInteractiveSlot(ctx)} {
		if _, err := e.admitInteractive(expired, metrics.ReadExemplars, e.batchTimeout); err != context.DeadlineExceeded {
			t.Fatalf("expired context: %v", err)
		}
	}
	if got := readAdmissionMetric(t, "requests_total", labels); got != before || e.InteractiveRefusals() != 0 {
		t.Fatal("expired contexts changed admission metrics")
	}
	if _, err := e.admitInteractive(t.Context(), metrics.ReadExemplars, time.Millisecond); err != ErrBusy || e.InteractiveRefusals() != 1 {
		t.Fatalf("own wait deadline: err=%v, refusals=%d", err, e.InteractiveRefusals())
	}
}

// A refresh has one admission ticket even when both execution workers wait.
// Admitted siblings never re-enter bounded admission.
func TestRefreshAdmissionIsAtomicAndLeavesCapacityForOtherReaders(t *testing.T) {
	a := newReadAdmission(6, 1, 1)
	for range 5 {
		if err := a.acquire(t.Context(), metrics.ReadPanel); err != nil {
			t.Fatal(err)
		}
	}
	b := newPanelBatchAdmission(a, 2)
	done := make(chan func(), 2)
	for range 2 {
		go func() {
			release, err := b.acquire(t.Context())
			if err != nil {
				t.Error(err)
				done <- nil
				return
			}
			done <- release
		}()
	}
	waitForReadWaiters(t, a, 2)
	// One queued refresh fills the ticket bound; another is refused as a unit.
	other := newPanelBatchAdmission(a, 2)
	for range 2 {
		if _, err := other.acquire(t.Context()); !errors.Is(err, errQueueFull) {
			t.Fatalf("other batch: %v", err)
		}
	}
	other.close()
	a.releaseN(metrics.ReadPanel, 2)
	for range 2 {
		release := <-done
		if release == nil {
			t.Fatal("sibling refused")
		}
		release()
	}
	if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
		t.Fatal(err)
	}
	a.release(metrics.ReadObservability)
	for range 15 {
		release, err := b.acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		release()
	}
	b.close()
	a.releaseN(metrics.ReadPanel, 3)
	if !a.tryShared() || a.batches != 0 {
		t.Fatal("batch leaked its reservation")
	}
}

func TestRefreshAdmissionKeepsDetachedFlightsAndReleasesCanceledWaiters(t *testing.T) {
	a := newReadAdmission(6, 1, 1)
	b := newPanelBatchAdmission(a, 2)
	release, err := b.acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	b.close()
	if a.active[panelClass] != 1 {
		t.Fatal("detached flight lost its slot")
	}
	release()
	if a.active[panelClass] != 0 {
		t.Fatal("detached flight leaked slots")
	}
	// A stale cache revalidation may start after the request closes its batch.
	release, err = b.acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if a.active[panelClass] != 1 {
		t.Fatal("late revalidation did not use single-slot admission")
	}
	release()
	for range 5 {
		if err := a.acquire(t.Context(), metrics.ReadPanel); err != nil {
			t.Fatal(err)
		}
	}
	c := newPanelBatchAdmission(a, 2)
	ctx, cancel := context.WithCancel(t.Context())
	failed := make(chan error, 1)
	go func() { _, err := c.acquire(ctx); failed <- err }()
	waitForReadWaiters(t, a, 1)
	cancel()
	if err := <-failed; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	c.close()
	a.releaseN(metrics.ReadPanel, 5)
	if !a.tryShared() || a.batches != 0 {
		t.Fatal("canceled batch leaked slots or queue")
	}
}

func TestRefreshPressureUsesEveryAvailablePanelSlot(t *testing.T) {
	a := newReadAdmission(6, 1, 48)
	if err := a.acquireWeighted(t.Context(), metrics.ReadPanel, 4, true); err != nil {
		t.Fatal(err)
	}
	if !a.tryShared() {
		t.Fatal("an available panel slot was stranded by a refresh budget")
	}
	if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
		t.Fatal(err)
	}
	a.release(metrics.ReadObservability)
	a.releaseN(metrics.ReadPanel, 4)
	if !a.tryShared() {
		t.Fatal("pressure did not clear")
	}
}

func TestRefusedRefreshEmitsNeitherCachedNorTextPanels(t *testing.T) {
	e := newFixtureExecutor(t)
	defer e.Close()
	e.SetCacheTTL(time.Minute)
	d := cacheDashboard()
	uncached := d.Panels[0]
	uncached.ID = "uncached"
	uncached.Query = &Spec{From: "spans", Measures: []string{"count()"}}
	d.Panels = append(d.Panels, uncached, Panel{ID: "note", Title: "Note", Viz: "text", Content: "hi"})
	if _, err := e.Run(t.Context(), RunRequest{Dashboard: d, Panels: []string{d.Panels[0].ID}}); err != nil {
		t.Fatal(err)
	}
	e.admission = newReadAdmission(1, 0, 0)
	if err := e.admission.acquire(t.Context(), metrics.ReadPanel); err != nil {
		t.Fatal(err)
	}
	defer e.admission.release(metrics.ReadPanel)
	sent := 0
	err := e.Stream(t.Context(), RunRequest{Dashboard: d}, func(Result) { sent++ })
	if !errors.Is(err, ErrBusy) || sent != 0 {
		t.Fatalf("err=%v emitted=%d", err, sent)
	}
	// Fresh and still-servable stale cache snapshots add no execution work.
	clock := e.now
	for _, age := range []time.Duration{0, 45 * time.Second} {
		e.now = func() time.Time { return clock().Add(age) }
		sent = 0
		err = e.Stream(t.Context(), RunRequest{Dashboard: d, Panels: []string{d.Panels[0].ID, "note"}}, func(Result) { sent++ })
		if err != nil || sent != 2 {
			t.Fatalf("cached refresh age=%s: err=%v emitted=%d", age, err, sent)
		}
		e.cache.mu.Lock()
		flights := len(e.cache.flights)
		e.cache.mu.Unlock()
		if flights != 0 {
			t.Fatal("overloaded cache snapshot launched a revalidation")
		}
	}
	sent = 0
	err = e.Stream(WithoutCachedResults(t.Context()), RunRequest{Dashboard: d, Panels: []string{d.Panels[0].ID, "note"}}, func(Result) { sent++ })
	if !errors.Is(err, ErrBusy) || sent != 0 {
		t.Fatalf("forced fresh refresh: err=%v emitted=%d", err, sent)
	}

}

func TestRefreshLeaseIncludesRevalidationsScheduledAfterResponse(t *testing.T) {
	a := newReadAdmission(3, 1, 4)
	b := newPanelBatchAdmission(a, 2)
	if err := b.admit(t.Context()); err != nil {
		t.Fatal(err)
	}
	releaseFlight := b.retainFlight()
	b.close()
	ctx := context.WithValue(t.Context(), panelBatchKey{}, b)
	release, err := b.acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	release()
	if a.active[panelClass] != 0 || a.batches != 1 {
		t.Fatal("pending flight must keep its ticket without retaining an idle connection")
	}
	releaseFlight()
	if a.active[panelClass] != 0 || a.batches != 0 {
		t.Fatal("late flight leaked lease")
	}
}

func TestRefreshYieldsSlotsWhileAwaitingAnotherBatchFlight(t *testing.T) {
	a := newReadAdmission(3, 1, 4)
	first := newPanelBatchAdmission(a, 2)
	if err := first.admit(t.Context()); err != nil {
		t.Fatal(err)
	}
	firstFlight := first.retainFlight()
	ctx := context.WithValue(t.Context(), panelBatchKey{}, first)
	release, err := first.acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	release()
	firstFlight()
	// The response can still be waiting for another batch's coalesced flight.
	// It must yield its now idle lease so that other flight can get connections.
	if a.active[panelClass] != 0 {
		t.Fatal("coalesced waiter retained idle slots")
	}
	second := newPanelBatchAdmission(a, 2)
	if err := second.admit(t.Context()); err != nil {
		t.Fatal(err)
	}
	otherCtx := context.WithValue(t.Context(), panelBatchKey{}, second)
	otherRelease, err := second.acquire(otherCtx)
	if err != nil {
		t.Fatal(err)
	}
	otherRelease()
	second.close()
	first.close()
	if a.active[panelClass] != 0 || a.batches != 0 {
		t.Fatal("refresh leaked capacity")
	}
}

type refreshGateEngine struct {
	Engine
	entered, release chan struct{}
	once             sync.Once
}

func (g *refreshGateEngine) QueryContext(ctx context.Context, query string, args ...any) (queryrows.Rows, error) {
	g.once.Do(func() {
		close(g.entered)
		select {
		case <-g.release:
		case <-ctx.Done():
		}
	})
	return g.Engine.QueryContext(ctx, query, args...)
}

func TestFullRefreshCoalescesWithoutAnotherExecutionTicket(t *testing.T) {
	e := newFixtureExecutor(t)
	defer e.Close()
	e.admission = newReadAdmission(1, 0, 0)
	e.parallel = 1
	gate := &refreshGateEngine{Engine: e.engine, entered: make(chan struct{}), release: make(chan struct{})}
	e.engine = gate
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	d := cacheDashboard()
	for i := 1; i < 15; i++ {
		p := d.Panels[0]
		p.ID = fmt.Sprint("panel_", i)
		q := *p.Query
		q.Limit = i
		p.Query = &q
		d.Panels = append(d.Panels, p)
	}
	type answer struct {
		results []Result
		err     error
	}
	first := make(chan answer, 1)
	go func() { r, err := e.Run(ctx, RunRequest{Dashboard: d}); first <- answer{r, err} }()
	select {
	case <-gate.entered:
	case a := <-first:
		t.Fatalf("first refresh returned before querying: %v", a.err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	deadline := time.Now().Add(time.Second)
	for {
		e.cache.mu.Lock()
		n := len(e.cache.flights)
		e.cache.mu.Unlock()
		if n == 15 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("whole refresh was not registered for coalescing")
		}
		time.Sleep(time.Millisecond)
	}
	second := make(chan answer, 1)
	other := d
	other.Name = "Second viewer"
	other.Panels = slices.Clone(d.Panels)
	for i := range other.Panels {
		other.Panels[i].ID = fmt.Sprint("copy_", i)
	}
	go func() { r, err := e.Run(ctx, RunRequest{Dashboard: other}); second <- answer{r, err} }()
	deadline = time.Now().Add(time.Second)
	for {
		e.cache.mu.Lock()
		joined := true
		for _, f := range e.cache.flights {
			joined = joined && f.waiters == 2
		}
		e.cache.mu.Unlock()
		if joined {
			break
		}
		select {
		case a := <-second:
			t.Fatalf("coalesced refresh refused: %v", a.err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("coalesced refresh never joined")
		}
		time.Sleep(time.Millisecond)
	}
	close(gate.release)
	for viewer, done := range []chan answer{first, second} {
		want := []Dashboard{d, other}[viewer]
		a := <-done
		if a.err != nil || len(a.results) != 15 {
			t.Fatalf("results=%d err=%v", len(a.results), a.err)
		}
		for i, r := range a.results {
			if r.Status != StatusOK || r.ID != want.Panels[i].ID {
				t.Fatalf("panel=%+v", r)
			}
		}
	}
}

func TestRefreshUsesTheLastAvailableGlobalPanelSlot(t *testing.T) {
	a := newReadAdmission(6, 1, 4)
	if err := a.acquireWeighted(t.Context(), metrics.ReadPanel, 4, true); err != nil {
		t.Fatal(err)
	}
	b := newPanelBatchAdmission(a, 2)
	if err := b.admit(t.Context()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	release, err := b.acquire(ctx)
	if err != nil {
		t.Fatalf("last global slot was stranded: %v", err)
	}
	if a.active[panelClass] != 5 {
		t.Fatalf("active panels=%d", a.active[panelClass])
	}
	if err := a.acquire(ctx, metrics.ReadObservability); err != nil {
		t.Fatal(err)
	}
	a.release(metrics.ReadObservability)
	release()
	b.close()
	a.releaseN(metrics.ReadPanel, 4)
	if a.batchActive != 0 || a.batches != 0 || !a.tryShared() {
		t.Fatal("refresh leaked capacity")
	}
}

func TestInteractiveBorrowingRetainsPanelProgressAndLendsIdleSlots(t *testing.T) {
	a := newReadAdmission(6, 1, 4)
	for range 6 {
		if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
			t.Fatal(err)
		}
	}
	b := newPanelBatchAdmission(a, 2)
	if err := b.admit(t.Context()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	panels := make(chan func(), 2)
	for range 2 {
		go func() {
			release, err := b.acquire(ctx)
			if err != nil {
				t.Error(err)
			}
			panels <- release
		}()
	}
	waitForReadWaiters(t, a, 2)
	interactive := make(chan error, 1)
	go func() { interactive <- a.acquire(ctx, metrics.ReadObservability) }()
	waitForReadWaiters(t, a, 3)
	a.release(metrics.ReadObservability)
	first := <-panels
	if first == nil {
		t.Fatal("interactive borrowing stranded panels")
	}
	a.release(metrics.ReadObservability)
	if err := <-interactive; err != nil {
		t.Fatal(err)
	}
	select {
	case <-panels:
		t.Fatal("sibling displaced interactive read")
	default:
	}
	first()
	second := <-panels
	if second == nil {
		t.Fatal("panel did not retain progress")
	}
	second()
	b.close()
	for range 5 {
		a.release(metrics.ReadObservability)
	}
	if !a.tryShared() || a.batches != 0 || a.batchActive != 0 {
		t.Fatal("reservation leaked capacity")
	}
}

// A running panel already supplies progress. Its sibling must not prevent a
// queued drill-down from borrowing the next released connection.
func TestPanelProgressDoesNotStarveInteractiveReplacement(t *testing.T) {
	a := newReadAdmission(3, 1, 4)
	if err := a.acquireWeighted(t.Context(), metrics.ReadPanel, 2, true); err != nil {
		t.Fatal(err)
	}
	if err := a.acquire(t.Context(), metrics.ReadObservability); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	interactive := make(chan error, 1)
	panel := make(chan error, 1)
	go func() { interactive <- a.acquire(ctx, metrics.ReadObservability) }()
	go func() { panel <- a.acquire(ctx, metrics.ReadPanel) }()
	waitForReadWaiters(t, a, 2)
	a.release(metrics.ReadPanel)
	select {
	case err := <-interactive:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("drill-down starved behind panel progress reservation")
	}
	select {
	case <-panel:
		t.Fatal("panel displaced interactive read while another panel was running")
	default:
	}
	a.release(metrics.ReadPanel)
	if err := <-panel; err != nil {
		t.Fatal(err)
	}
	a.release(metrics.ReadPanel)
	a.releaseN(metrics.ReadObservability, 2)
}

// Collect through the process registry so these checks exercise production
// source installation, label spelling and the scheduler's own bookkeeping.
func readAdmissionMetric(t *testing.T, name string, labels map[string]string) float64 {
	t.Helper()
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, family := range families {
		if family.GetName() != "pitot_read_admission_"+name {
			continue
		}
		for _, sample := range family.Metric {
			if len(sample.Label) != len(labels) {
				continue
			}
			match := true
			for _, l := range sample.Label {
				if labels[l.GetName()] != l.GetValue() {
					match = false
					break
				}
			}
			if match {
				if sample.Counter != nil {
					return sample.Counter.GetValue()
				}
				if sample.Histogram != nil {
					return sample.Histogram.GetSampleSum()
				}
				return sample.Gauge.GetValue()
			}
		}
	}
	return 0
}

func TestReadAdmissionGaugesFollowQueuedAndHeldSlots(t *testing.T) {
	old := NewExecutor(pooledEngine{pool: 8}, 30)
	e := NewExecutor(pooledEngine{pool: 8}, 30)
	e.admission = newReadAdmission(1, 0, 0)
	defer e.Close()
	old.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	release, err := e.admitInteractive(ctx, metrics.ReadSchema, e.batchTimeout)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := e.admitInteractive(ctx, metrics.ReadVariables, e.batchTimeout); done <- err }()
	waitForReadWaiters(t, e.admission, 1)
	check := func(name, key, value string, want float64) {
		t.Helper()
		if got := readAdmissionMetric(t, name, map[string]string{key: value}); got != want {
			t.Errorf("%s{%s=%s} = %v, want %v", name, key, value, got, want)
		}
	}
	check("slots", "class", "shared", 1)
	check("in_use", "path", "schema", 1)
	check("queue_depth", "path", "variables", 1)
	cancel()
	if err := <-done; err != context.Canceled {
		t.Fatalf("canceled waiter: %v", err)
	}
	release()
	check("queue_depth", "path", "variables", 0)
	check("in_use", "path", "schema", 0)
}

func TestPanelAdmissionWaitExcludesSiblingExecution(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := newReadAdmission(1, 0, 1)
		b := newPanelBatchAdmission(a, 1)
		if err := b.admit(t.Context()); err != nil {
			t.Fatal(err)
		}
		defer b.close()
		labels := map[string]string{"path": "panel", "status": "admitted"}
		before := readAdmissionMetric(t, "wait_seconds", labels)
		first, err := b.acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		second := make(chan error, 1)
		go func() {
			release, err := b.acquire(t.Context())
			if err == nil {
				release()
			}
			second <- err
		}()
		// The sibling waits locally for two seconds. Queue a competing read to
		// occupy the global slot for one more second after the first panel.
		time.Sleep(2 * time.Second)
		click := make(chan error, 1)
		go func() { click <- a.acquire(t.Context(), metrics.ReadObservability) }()
		synctest.Wait()
		first()
		if err := <-click; err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		time.Sleep(time.Second)
		a.release(metrics.ReadObservability)
		if err := <-second; err != nil {
			t.Fatal(err)
		}
		if got := readAdmissionMetric(t, "wait_seconds", labels) - before; math.Abs(got-1) > 1e-9 {
			t.Fatalf("global panel wait = %gs, want 1s", got)
		}
	})
}
