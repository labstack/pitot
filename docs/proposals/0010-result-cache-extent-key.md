# Result-cache key normalization and an extent cache

Status: Accepted
Date: 2026-11-15
Pull request: [#529](https://github.com/labstack/pitot/pull/529) (Phases 1–2); Phases 3–4 remain open on [#477](https://github.com/labstack/pitot/issues/477)

## Summary

Rework the dashboard result cache so a panel's cache key depends only on what
actually changes its result, and so the stable, already-computed part of a
relative window is reused instead of recomputed every refresh. Key on a
normalized panel spec, the resolved bucket interval, and only the variables the
panel references; align relative windows to the resolved step; and cache the
closed buckets older than the rollup watermark with a long TTL, re-querying only
the moving tail. This follows the query-frontend extent cache in Mimir, Cortex,
and Loki, and Druid's per-segment result cache.

## Motivation

The result cache (`internal/query/exec.go`, `internal/query/result_cache.go`)
rarely hits, so a single viewer re-runs DuckDB for work it just did. The engine
audit found several independent reasons, all in how the key is built and how
windows are chosen:

- **Raw pixel width in the key.** The key uses the raw viewport `Width`
  (`exec.go:417,478`, `result_cache.go:445-452`) even though `AutoInterval`
  (`bucket.go:40-52`) quantizes it to a handful of intervals. Every viewport
  width therefore starts its own DuckDB run, although most resolve to the same
  bucket grain.
- **Whole-dashboard hashing.** The key hashes the whole dashboard, so any edit
  invalidates every panel, and two identical panels on different dashboards
  never share a result.
- **All variables, not referenced ones.** The key includes every dashboard
  variable rather than only those the panel's query references, so changing an
  unrelated variable misses the cache.
- **TTL shorter than the refresh period.** The default TTL is 10s
  (`config.go:101`) against a 30s refresh (`exec.go:167-168`), so an entry
  expires before the next refresh reads it: a single viewer sees a 0% hit rate.
- **Unaligned relative windows.** Relative windows are not step-aligned, so no
  two refreshes cover the same buckets and the cache cannot reuse a prior run.

(See issue: "result-cache key fragments and TTL is shorter than the refresh
period".)

## Goals and non-goals

Goals:

- A cache key that changes only when the panel's result would change: the
  normalized panel spec, the resolved interval, and the referenced variables.
- Hits across refreshes of the same panel, across identical panels on different
  dashboards, and across viewport widths that resolve to the same interval.
- Reuse of the stable, closed-bucket portion of a relative window, recomputing
  only the tail that is still changing.

Non-goals:

- No change to compiled SQL or to the arbitrary-SQL safety boundary. Key
  normalization (Phase 2) is for keying only and never alters the statement or
  parameters sent to the engine; only step-aligned relative windows (Phase 3)
  change query inputs, by snapping bucketed relative `[start, end)` bounds to
  the resolved step grid (which shifts edge-bucket membership; see Risks).
- No new storage-level freshness horizon; the extent split uses the existing
  snapshot-consistent rollup horizon and invalidates closed extents when late
  publications, compaction, or retention touch their event-time range. Raising
  the default live `QueryCacheTTL` (e.g. from `10s` to `60s`) intentionally
  allows a scheduled 30s refresh to receive a cached result up to
  `QueryCacheTTL` old while background stale-while-revalidate refreshes it.

## Design

**Normalized key.** Build the key from a canonical form of the single panel's
query (spec fields in a fixed order, with display-only fields such as raw pixel
width removed), the interval that `AutoInterval` resolves the width to, and only
the variables the panel's query references. Panels that produce the same
statement over the same interval and variables share one entry regardless of the
dashboard they live on or the exact viewport width.

**Step-aligned relative windows.** For bucketed queries (`interval > 0`), snap a
relative window's start and end to the resolved step grid before keying and
querying (`ceil` on `end` so live sub-step events are not dropped), so
successive refreshes of a "last 1h" panel cover aligned bucket boundaries and a
refresh can reuse prior buckets. Because `ceil` can place `window.End` ahead of
the resolved query time (`result_cache.go` measures entry age from the stamp),
clamp each stored entry's stamp to `min(window.End, queryNow)` (or stamp with
computation time) so a future-rounded `end` never produces a negative entry age
that outlives `QueryCacheTTL`. Unbucketed raw panels keep exact `[start, end)`
bounds.

**Extent cache.** Split a bucketed window at the snapshot-consistent rollup
horizon (`min(coverage.FreshTo(), now - safety_lag)`). Buckets older than that
horizon are closed unless late-arriving data lands in their event-time range, so
cache them with a long TTL keyed by the aligned extent and re-query only the
open tail on each refresh, stitching the cached closed extent to the fresh tail
(following Mimir, Cortex, Loki, and Druid). Because `FreshTo` tracks ingest time
rather than event time, a later batch can still carry events inside `[start,
split)`: the extent cache subscribes to batch publication (using each batch's
`SpanTime`/`LogTime`/`MetricTime` footer bounds, treating unknown bounds as
overlapping; for rollup-backed extents, firing when the batch's rollup/partial
write commits) as well as compaction and retention retirement, immediately
evicting any overlapping closed extent. To keep both hits and insertions
snapshot-consistent, each panel run pins one read snapshot together with the
monotonic invalidation generation: an extent lookup hits only when the cached
entry's recorded generation equals the caller's pinned generation (otherwise the
reader computes `[start, split)` from its own pinned snapshot rather than mixing
a newer cached extent with an older tail), and insertion under the extent mutex
drops the result if an overlapping invalidation advanced the generation after
the snapshot was pinned.

**TTL and revalidation.** Set the live (tail) TTL at least as long as the
refresh period and retain today's half-TTL background stale-while-revalidate on
the live tail (and on whole-window entries before Phase 4). Closed extents omit
periodic half-TTL background polling because overlapping publications and
retirements evict them directly; their long TTL acts only as a bounded expiry
backstop.

## Alternatives

- **Just raise the TTL.** Lengthening the TTL past the refresh period fixes the
  single-viewer 0% hit rate but leaves the key fragmentation (pixel width, whole
  dashboard, all variables, unaligned windows), so cross-panel and cross-refresh
  reuse still miss. The TTL change is the cheapest first step and can ship alone,
  but it is not sufficient.
- **Cache only whole-window results.** Simpler than an extent cache, but a
  relative window never repeats exactly, so a whole-window entry for "last 1h"
  is stale on the next refresh. Extents are what make a moving window reusable.

## Risks

- Normalization must be exact: two panels share an entry only if their
  statements and results are truly identical, so the canonical form must capture
  every field that affects the result and nothing that does not. A missed field
  would serve a wrong result.
- Stitching a cached closed extent to a fresh tail must preserve the exact
  bucket boundaries and any cross-bucket aggregation, or a boundary bucket could
  be double-counted or dropped.
- The watermark split must use the same watermark the rollups use, or a closed
  extent could cache a bucket that is still changing.

## Open questions

- Does the extent cache live at the result-cache layer (keyed extents of the
  frame) or deeper, and how does it interact with the result cache's existing
  single-flight coalescing?
- Which variables count as "referenced" — only those in the compiled statement,
  or also those in filters that were dropped as All?
- What is the measured hit-rate and latency improvement versus the TTL-only
  change alone, on non-pico data?

## Research validation

A three-angle research pass (prior art, in-codebase fit, performance) was run
before build, grounded in the current result-cache code and the
`v2026.11.8-alpha` read-gate benchmark.

**Headline correction — 0010 is a repeated-request / cross-viewer efficiency
change, not a lever for the sustained read-rate gate.** The gate fails on
`drill-traces` (19/1000) and `trace-detail` (75/1000). Neither is a time-bucketed
additive aggregate the extent cache can split and stitch: `trace-detail` is a
point lookup by `trace_id` and is already whole-result-cached end to end
(`cachedTraces.Trace`), and `drill-traces` is a ranking/dedup scan over the
window that does not decompose over per-bucket partials. The one op the extent
cache fits — `dashboard-refresh`, which reads the bucketed `service_rollup` — is
the cheap, already-passing op (837/1000). And result caching only helps
*repeated* keys: a load that reads varied traces gets a ~0% hit rate whatever the
TTL or key shape. So dedicated trace proposals own the two failing ops —
**0012** (bounded per-minute span exemplars, #504) owns `drill-traces` and
**0013** (per-batch `logs.fidx` trace-log index and fenced index probes, #507)
owns `trace-detail`, while **0007** covers summary-rollup aggregates only —
**0011 owns p99 under pressure**, and 0010 improves multi-viewer and
refresh-cadence efficiency on top. State this in the proposal: do not credit
0010 (or 0007) with trace-read gate throughput.

**Prior art.** The extent cache is the Grafana Mimir/Cortex/Thanos query-frontend
pattern: split a range query, cache answered extents, detect partial overlap,
re-query only the missing sub-range, stitch cached + fresh. Step alignment
(`align-queries-with-step`) is their precondition for caching a range at all.
Thanos `response-cache-max-freshness` (default 1m) is a time-based "do not cache
the moving tail" floor; pitot's rollup watermark is a better, data-driven version
of the same guard — keep both (`min(watermark, now − freshness)`). TimescaleDB
real-time continuous aggregates are the watermark split as a storage primitive
(`cagg_watermark`: read materialized below, compute live above) and carry the
late-data caution. Druid per-segment caching keys on an immutable boundary and
never caches the real-time segment. ClickHouse's query cache keys on the
canonical AST with display-only settings stripped and refuses non-deterministic
queries by default (the `now()` trap). Request coalescing
(`golang.org/x/sync/singleflight`) is the stampede guard — pitot already has an
equivalent (`cacheFlight`).

**Current mechanics (in-codebase).** `panelCacheKey`
(`result_cache.go:456`) keys on `Spec` (a sha256 of the *whole* dashboard JSON —
any panel edit busts every panel), `Vars` (*all* resolved variables, not the
panel's referenced set), and `Width` (the *raw* pixel width), confirming audit
items (a)-(c). `QueryCacheTTL` defaults to `10s` (`config.go:101`) against the
~30s refresh, so a lone viewer's scheduled refresh always ages out → cold miss
(item d). `AutoInterval` (`bucket.go:40-52`) quantizes width over a fixed ladder,
so a wide band of pixel widths resolves to the same interval — the resolved
interval, not the raw width, is the only width-derived input that changes a
result. A per-panel referenced-variable set is cheaply derivable from
`checked.Filters[p.ID]` → `Filter.Params` (plus SQL-AST params for arbitrary-SQL
panels, plus any measure params). The single-flight (`cacheFlight`,
`result_cache.go:80`) and LRU bounds (1024 entries / 64 MiB,
`sizing.go:47-48`) already exist. `TestPanelCacheKeyCoversRequest` guards the key
shape and must be extended with any change.

**Watermark — use the snapshot-consistent horizon.** The proposal says "the same
watermark the rollups use," but there are two: `RollupWatermark`
(`duck.go:2740`, an in-memory atomic resolved in a standalone preflight, *not*
tied to the panel's pinned Parquet snapshot) and `coverage.FreshTo()`
(`exec.go:751`, read inside the panel's read transaction). The extent split must
use the **snapshot-consistent** `coverage.FreshTo()`, or a closed extent can be
cached against a horizon the panel's own snapshot does not match. The freshness
signal is resolved today only for rollup-planned panels (`exec.go:731-749`); raw
spans/logs panels have no exposed ingest horizon, so for them the closed boundary
must come from footer event-time bounds or the split falls back to off.

**Required revisions before build:**
1. **Reframe the contribution** (above): 0010 is cross-viewer/repeated-request
   efficiency; the failing trace ops belong to 0012 and 0013 (while 0007 covers
   summary-rollup aggregates); measuring ~0 gate movement from 0010 alone is the
   expected, confirming result.
2. **Split Feature 1 (key + TTL normalization) from Feature 2 (extent cache).**
   Feature 1 is cheap and independently valuable. **Gate the extent cache behind
   0007** — it only pays off once there is an additive aggregate to split, and it
   needs the watermark/safety-lag boundary to exist.
3. **Resolve and step-align the relative window before it touches the key or the
   query** — one operation, not two. The key carries the resolved,
   interval-aligned `[start, end)`, never the literal range or an unresolved
   `now()` (the non-determinism trap).
4. **Closed/open boundary = `min(coverage.FreshTo(), now − safety_lag)`**, reusing
   the rollup's existing safety-lag, never wall clock, with a `max-freshness`
   floor as belt-and-suspenders against late data.
5. **Half-open `[start, end)` stitch at `floor(freshTo, interval)` on the
   `1970-01-01` bucket grid**, so the boundary bucket is counted exactly once
   (mirror the clip discipline in `limitBatchFrames`, `exec.go:619`); **recompute
   Totals over the full window** rather than stitching them (Totals are a separate
   no-bucket scan).
6. **Referenced-variable set must be the transitive closure** (a variable
   expression can reference other variables); under-computing it serves a wrong
   result. Keep and extend `TestPanelCacheKeyCoversRequest` with a property check
   (same reduced key ⇒ identical result under perturbation of the dropped fields).
7. **Bounded memory for extent entries.** A long TTL does not protect an entry
   from LRU eviction in the shared 64 MiB pool, and storing a whole-window result
   per refresh explodes entry count; store the closed-prefix aggregate once per
   `(panel, interval, referenced-vars)` and give extent entries a separate budget
   or reservation.
8. **Subscribe the extent cache to late-publication, compaction, and retention
   invalidation.** `FreshTo` is an ingest-time horizon, so a newly published
   batch (or its committed rollup/partial pass) whose signal event-time bounds
   overlap `[start, split)` — or unknown footer bounds — must evict matching
   closed extents alongside compaction/retention retirement; closed extents then
   skip periodic half-TTL background polling and rely on long-TTL expiry as a
   safety net, while the live tail retains half-TTL revalidation.
9. **Key normalization is key-only; step alignment is Phase 3 only.** Phase 2
   never alters the statement or bounds sent to the engine (only Phase 3 rounds
   relative bucketed `[start, end)` bounds); arbitrary-SQL panels are
   key-normalization-only in the first phases and opt out of both step alignment
   and the extent split (they carry a `metricLookback` back-scan the split must
   respect).

**Phased build sequence:**
- **Phase 1 — TTL ≥ refresh (one line).** Raise the `QueryCacheTTL` default past
  the refresh period (`config.go:101`, e.g. `60s`); the stale-while-revalidate
  path already serves one background refresh. Converts a lone viewer from ~0% to a
  high hit rate. Zero code-path change.
- **Phase 2 — normalized key.** Replace `Width` with the resolved interval, scope
  `Vars` to the panel's referenced set, and (last, largest) move from the
  whole-dashboard hash to a per-panel spec hash. Pure key change; coarser keys
  make more requests coalesce onto one flight. Update the covering test.
- **Phase 3 — step-aligned relative windows** (`resolveWindow`,
  `timerange.go`), compatible with the `1970-01-01` grid and SQL `metricLookback`,
  clamping stored cache stamps to `min(window.End, queryNow)` so `ceil`-aligned
  windows never start with negative age and outlive `QueryCacheTTL`.
  Makes consecutive refreshes target identical bucket ranges (precondition for any
  extent reuse) and stabilizes the Phase-2 key across refreshes.
- **Phase 4 — extent cache (hardest, gated behind 0007).** Split at
  `floor(min(coverage.FreshTo(), now - safety_lag), interval)`, cache the closed
  half under an aligned `[start, split)` long-TTL flight tagged with the pinned
  invalidation generation (requiring `entry.gen == pinnedGen` on hit so closed
  and tail halves never mix snapshots) and evicted on overlapping batch/rollup
  publication or retirement (no half-TTL timer polling on closed extents),
  re-query only the tail with live-TTL + half-TTL revalidation, and stitch
  half-open. Highest correctness surface (watermark race, snapshot/generation
  matching, late-data invalidation, boundary bucket); gate on those tests and a
  measured long-window raw-aggregate cost.

**Risks (ranked):** (1) a watermark race caches a still-changing bucket and the
long TTL serves it wrong for the whole TTL; (2) stitch-seam double-count or drop;
(3) the referenced-variable reduction drops a result-affecting field; (4) LRU
eviction defeats the long TTL, or extent entries blow the 64 MiB budget; (5) the
step-aligned window is a visible semantic change whose `ceil`-rounded `end` must
not advance the cache entry stamp past `queryNow`.

**Measurement.** A/B one lever per branch against the same Hetzner ccx33 read
gate, never co-merged: 0012 moves `drill-traces` and 0013 moves `trace-detail`,
while 0007 moves summary-rollup maintenance and rollup-backed aggregate panels;
0010 should move the multi-viewer hit rate and `dashboard-refresh` cost but
**not** the failing trace ops; 0011 changes p99. Add a multi-viewer test (a single stream cannot
exercise cross-viewer sharing) and report the cache hit rate so a gain is not
mis-attributed.

**Implementation.** Phases 1–2 raise the live TTL to one minute and share
whole-panel results by the effective panel spec, resolved interval, window and
referenced variables (including All and transitive dependencies). A relative
key records its span and shift. Execution still uses the exact requested
half-open bounds. Phase 3 will align relative windows. Phase 4 remains gated
behind Proposal 0007 and the extent correctness tests above.
