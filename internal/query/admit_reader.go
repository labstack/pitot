package query

import (
	"context"
	"sync"
	"time"

	"github.com/labstack/pitot/internal/metrics"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/telemetry"
)

// AdmitReader routes reads through the interactive lane. Each result holds its
// slot until the caller exhausts or closes its rows.
func (e *Executor) AdmitReader(inner queryrows.Queryer, path metrics.ReadAdmissionPath) queryrows.Queryer {
	return &admittingQueryer{inner: inner, exec: e, path: path}
}

type admittingQueryer struct {
	path  metrics.ReadAdmissionPath
	inner queryrows.Queryer
	exec  *Executor
}

// Annotation reads carry a ten-second transaction deadline. Shed a queued
// request with time left for that deadline to distinguish execution failures.
func (a *admittingQueryer) waitBudget() time.Duration {
	if a.path == metrics.ReadAnnotations {
		return min(a.exec.batchTimeout, 5*time.Second)
	}
	return a.exec.batchTimeout
}

func (a *admittingQueryer) QueryContext(ctx context.Context, query string, args ...any) (queryrows.Rows, error) {
	release, err := a.exec.admitInteractive(ctx, a.path, a.waitBudget())
	if err != nil {
		return nil, err
	}
	handedOff := false
	defer func() {
		if !handedOff {
			release()
		}
	}()
	rows, err := a.inner.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	handedOff = true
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
	release, err := a.exec.admitInteractive(ctx, a.path, a.waitBudget())
	if err != nil {
		return err
	}
	defer release()
	return rt.WithReadTransaction(a.exec.withInteractiveSlot(ctx), func(db queryrows.Queryer) error {
		return read(transactionReader{db: db, exec: a.exec})
	})
}

// The transaction callback supplies its own query contexts. Preserve their
// cancellation and values while forwarding the transaction's slot ownership.
type transactionReader struct {
	db   queryrows.Queryer
	exec *Executor
}

func (r transactionReader) QueryContext(ctx context.Context, query string, args ...any) (queryrows.Rows, error) {
	return r.db.QueryContext(r.exec.withInteractiveSlot(ctx), query, args...)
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
	release, err := a.exec.admitInteractive(ctx, metrics.ReadTraceDetail, a.exec.batchTimeout)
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

// Only a full queue or an exhausted admission budget signals read pressure
// to the ingest writer. A caller can run out of execution time on an idle pool.
func (e *Executor) admitInteractive(ctx context.Context, path metrics.ReadAdmissionPath, waitBudget time.Duration) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if ctx.Value(interactiveSlotKey{}) == e {
		return func() {}, nil
	}
	started := time.Now()
	wait, cancel := context.WithTimeout(ctx, waitBudget)
	defer cancel()
	err := e.admission.acquire(wait, path)
	elapsed := time.Since(started).Seconds()
	if err == nil {
		metrics.RecordReadAdmission(path, metrics.ReadAdmitted, elapsed)
		markStarted(ctx)
		return func() { e.admission.release(path) }, nil
	}
	if callerErr := ctx.Err(); callerErr != nil {
		metrics.RecordReadAdmission(path, metrics.ReadCanceled, elapsed)
		return nil, callerErr
	}
	metrics.RecordReadAdmission(path, admissionOutcome(err), elapsed)
	e.interactiveRefusals.Add(1)
	return nil, ErrBusy
}

// admittedRows releases its slot once, at exhaustion or close.
type admittedRows struct {
	queryrows.Rows
	release func()
	once    sync.Once
}

func (r *admittedRows) Close() error {
	defer r.once.Do(r.release)
	return r.Rows.Close()
}

func (r *admittedRows) Next() bool {
	ok := r.Rows.Next()
	if !ok {
		r.once.Do(r.release)
	}
	return ok
}
