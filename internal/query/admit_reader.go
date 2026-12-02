package query

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/labstack/pitot/internal/metrics"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/telemetry"
)

// AdmitReader routes reads through the interactive lane. Each result holds its
// slot until the caller closes its rows.
func (e *Executor) AdmitReader(inner queryrows.Queryer, path metrics.ReadAdmissionPath) queryrows.Queryer {
	return &admittingQueryer{inner: inner, exec: e, path: path}
}

type admittingQueryer struct {
	path  metrics.ReadAdmissionPath
	inner queryrows.Queryer
	exec  *Executor
}

func (a *admittingQueryer) QueryContext(ctx context.Context, query string, args ...any) (queryrows.Rows, error) {
	release, err := a.exec.admitInteractive(ctx, a.path)
	if err != nil {
		return nil, err
	}
	rows, err := a.inner.QueryContext(ctx, query, args...)
	if err != nil {
		release()
		return nil, err
	}
	return &admittedRows{Rows: rows, release: release}, nil
}

// WithReadTransaction admits the whole callback as one unit and runs it on the
// wrapped surface's own read transaction, so a reader that needs a single
// consistent snapshot (annotations reads deploys, anomalies, and the watermark
// together) keeps it and takes one slot for the run rather than one per
// sub-read. A surface without transaction support runs the callback against
// this admitting queryer instead, so its reads are still admitted.
func (a *admittingQueryer) WithReadTransaction(ctx context.Context, read func(queryrows.Queryer) error) error {
	rt, ok := a.inner.(queryrows.ReadTransactioner)
	if !ok {
		return read(a)
	}
	release, err := a.exec.admitInteractive(ctx, a.path)
	if err != nil {
		return err
	}
	defer release()
	return rt.WithReadTransaction(a.exec.withInteractiveSlot(ctx), read)
}

// DefaultNamespace forwards to the wrapped surface when it exposes one, matching
// the optional-interface probe callers use, and is empty otherwise.
func (a *admittingQueryer) DefaultNamespace() string {
	if d, ok := a.inner.(interface{ DefaultNamespace() string }); ok {
		return d.DefaultNamespace()
	}
	return ""
}

// TraceDetailReader reads a trace's spans and logs from the batch indexes, as
// the engine does.
type TraceDetailReader interface {
	TraceDetail(context.Context, telemetry.TraceQuery) (telemetry.TraceDetail, error)
}

// AdmitTraceDetail admits each indexed trace read as one interactive read. The
// trace's logs were a DuckDB query admitted through AdmitReader; they are now
// read from logs.fidx beside the spans, and the pair keeps the slot, deadline
// and shedding that query had. Trace detail reached through CachedTraces is
// already admitted and uses the raw engine.
func (e *Executor) AdmitTraceDetail(inner TraceDetailReader) TraceDetailReader {
	return admittingTraces{inner: inner, exec: e}
}

type admittingTraces struct {
	inner TraceDetailReader
	exec  *Executor
}

func (a admittingTraces) TraceDetail(ctx context.Context, query telemetry.TraceQuery) (telemetry.TraceDetail, error) {
	release, err := a.exec.admitInteractive(ctx, metrics.ReadTraceDetail)
	if err != nil {
		return telemetry.TraceDetail{}, err
	}
	defer release()
	return a.inner.TraceDetail(ctx, query)
}

type interactiveSlotKey struct{}

// Only sequential work within the owning executor may inherit its slot.
func (e *Executor) withInteractiveSlot(ctx context.Context) context.Context {
	return context.WithValue(ctx, interactiveSlotKey{}, e)
}

// admitInteractive takes one interactive slot, bounding the wait by the batch
// timeout as the exemplar and trace-detail path does, so a deadline-less caller
// (a background or MCP read) cannot sit in the bounded queue indefinitely. A
// full queue or an expired wait is counted as an interactive refusal and
// returned as ErrBusy, except when the caller's own context ended first. These
// refusals share the executor's interactive-pressure counter, so a flood of
// routed observability or annotation reads also feeds ingest backpressure —
// intended, since interactive read starvation is exactly when ingest should
// yield.
func (e *Executor) admitInteractive(ctx context.Context, path metrics.ReadAdmissionPath) (func(), error) {
	if ctx.Value(interactiveSlotKey{}) == e {
		return func() {}, nil
	}
	started := time.Now()
	wait, cancel := context.WithTimeout(ctx, e.batchTimeout)
	defer cancel()
	err := e.admission.acquire(wait, path)
	metrics.RecordReadAdmission(path, admissionOutcome(err), time.Since(started).Seconds())
	if errors.Is(err, errQueueFull) || errors.Is(err, context.DeadlineExceeded) {
		e.interactiveRefusals.Add(1)
	}
	switch {
	case err == nil:
		markStarted(ctx)
		return func() { e.admission.release(path) }, nil
	case ctx.Err() != nil:
		return nil, ctx.Err()
	default:
		return nil, ErrBusy
	}
}

// admittedRows releases the admission slot when the wrapped rows close. Close is
// idempotent, so a double close or a close after exhaustion releases the slot
// exactly once.
type admittedRows struct {
	queryrows.Rows
	release func()
	once    sync.Once
}

func (r *admittedRows) Close() error {
	err := r.Rows.Close()
	r.once.Do(r.release)
	return err
}
