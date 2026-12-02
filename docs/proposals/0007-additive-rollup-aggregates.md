# Additive per-batch rollup aggregates

Status: Phase 1 implemented
Date: 2026-11-14
Related issues: #278 and #477

## Summary

Store span, log, resource and service minute summaries as per-batch partials in
the disposable read cache. Merge active partials at read time and fold them
during compaction. Endpoint, receiver and edge summaries retain their analytical
watermarks.

## Motivation

The previous `refreshServiceRollup` discovered the affected keys for a pass, derived one
event-time hull `[min(bucket), max(bucket)+1m)`, and re-scanned raw Parquet over
that hull once per key-chunk to rebuild every summary. This has three
structural costs, all surfaced by the engine audit:

- **A poison pill.** One span with an old `start_time` widens the hull to days,
  and the unfiltered `log_agg`/`metric_agg` statements then OOM or hold the
  write gate, freezing the watermark for every service-derived rollup.
  (See issue: "one late or clock-skewed span stalls every service-derived
  rollup".)
- **Cost = chunks × hull.** Unordered affected keys reuse the global `[lo,hi)`,
  and the `struct_pack(...) IN (...)` predicate does not push into the Parquet
  scan, so each 1000-key chunk decodes the whole hull. A 60k-key backfill is
  ~60 chunks × four full span scans.
- **Delete churn and a convention-only uniqueness invariant.** Each pass deletes
  its window and reinserts grouped rows, and correctness depends on every
  insert path keeping the delete-first/group-by discipline.

The repository already runs the additive model for `read_trace_exemplars` and
`read_resource_seconds` via `read_batches` markers and
`transferBatchCacheLocked` (`internal/engine/batch_cache.go`). This
proposal generalizes that proven mechanism to the summary rollups.

## Goals and non-goals

Goals:

- Make summary-rollup maintenance cost proportional to new rows.
- Remove the event-time hull, the IN-list chunking, the poison pill, and the
  per-pass delete churn for the summaries moved onto the model.
- Preserve exact aggregates, histogram bins, NOT NULL keys, and the existing
  read contracts.

Non-goals:

- No change to the canonical Parquet telemetry format in the first phase (the
  partials live in the disposable DuckDB read cache, which is already
  version-gated and rebuildable).
- No change to `edge_rollup`, `receiver_rollup`, or the top-128 route fold,
  which are join-shaped or order-dependent and stay on watermark
  re-aggregation.

## Phase 1 design

The cache writer groups each new immutable file by its batch ID and logical
minute key. It commits all four summaries and the `read_batches` marker in one
transaction. Span partials store counts, duration sums and extrema, and scale-3
histograms. Service counts combine span and log populations with zero-count
service-minutes from metric resources. Resource identities retain their projected
fields and exact first and last timestamps.

Every read pins the file catalog and reads markers and partials in one DuckDB
transaction. Only cached IDs in that catalog contribute. Uncached active files
supply the same aggregates from Parquet. Each public relation merges its complete
logical key, including histogram counts per bin. Fractions and averages are
computed from counts and sums after merging. The publication horizon supplies
additive ingest coverage and the last completed detector minute. Span and log
rates use the requested event-time interval.

Compaction folds the input partials before marking the output complete. A busy
cache writer defers the fold, so the published output can be read from Parquet
in the meantime. Readers on either side of the catalog swap see one generation.
The worker subsequently removes retired contributions.

The endpoint top-128 route fold depends on all routes in a service-minute.
Receiver summaries depend on retry winners and time-ordered counter changes,
and edges join spans across files. These stay on the analytical writer.
Endpoint and receiver discovery considers only routed spans and recognized
receiver metrics respectively. Their distinct keys are ordered by bucket,
namespace and service. Each chunk binds its own half-open minute range against
the captured catalog, using each signal's own footer bounds.

Phase 1 uses read-cache version 22 and rollup schema version 7. A mismatch
rebuilds the disposable partials from active files in bounded batches.
A future immutable sidecar could avoid this rebuild and would require a
canonical batch-format change.

## Alternatives

- **Keep raw re-aggregation, fix the cliffs only.** Bucket-order the affected
  keys with per-chunk bounds and key-filter the log/metric aggregates. Removes
  the poison pill and most of the chunks × hull cost without a model change.
  This is the lower-risk fallback if the additive model does not pay off, and
  the two are not mutually exclusive — the cliff fixes can ship first.
- **Materialized views.** DuckDB has no incremental materialized views that fit
  this ingest pattern; emulating them would reproduce the current rescan.

## Risks

- Correctness of additive merges for every statistic, especially histogram bin
  alignment and the endpoint top-128 fold (which is why the fold stays on
  re-aggregation).
- Read-time merge cost for very long windows; mitigated by folding partials
  during compaction so a read never merges more partials than live batches.
- Cache-version and rebuild semantics must cover the new partial tables.

## Prior art

ClickHouse's `AggregatingMergeTree` combines aggregate states at query time
and folds them during background merges. The compaction fold here serves the
same purpose. Apache Druid's ingestion-time rollup is also relevant to the
proposed immutable sidecar.

## Follow-up measurement

Measure read-time merging on representative 30-day panels and compare ingest,
rebuild and compaction costs before considering an immutable sidecar.
