# Mergeable latency sketch and derived service rollup

Status: Implemented
Date: 2026-11-14
Pull request: [#527](https://github.com/labstack/pitot/pull/527)

## Summary

Stop storing final, unmergeable p50/p95 values in `service_rollup`. Derive
service latency percentiles, error rate, and counts from the mergeable
`span_rollup` histogram and counts at read time, so every surface computes the
same number and any window is re-aggregable. The public `service_rollup`
relation retains additive counts for SQL consumers and service discovery.

## Motivation

Before this change, `service_rollup` stored final per-minute t-digest results in
`p50_ms` and `p95_ms`. Consumers combined those results in different ways:

- Alerts took an unweighted `avg(p95_ms)` and `avg(error_rate)`
  (`internal/alert/engine.go:520-530`).
- The overview took `MAX(p95_ms)` (`internal/observability/latency_sql.go:15`).
- Dashboards merged the `span_rollup` histogram correctly
  (`internal/query/rollup_compile.go:75-81`).

The same service and window could therefore report three different p95 values. (See
issue: "three percentile merges disagree for the same service and window".)
The `span_rollup` histogram is already a mergeable, OTel-style scale-3
exponential histogram, so the correct value is already computable — it is simply
not used consistently.

## Goals and non-goals

Goals:

- One definition of service p50/p95/error rate, computed from mergeable inputs,
  used by alerts, the overview, anomaly detection, and dashboards.
- Re-aggregable over any window without a stored final percentile.
- Remove the t-digest scan and the `COUNT(DISTINCT m.name)` aggregate from the
  rollup pass.

Non-goals:

- No change to the histogram layout or its bin semantics.
- No new precision guarantee beyond what the existing scale-3 histogram gives;
  this proposal makes the existing precision consistent, not finer.

## Design

Percentiles for a service over a window are read from the summed `span_rollup`
histogram for that service and window, using the same bin-interpolation the
dashboards already use. Error rate is `sum(error spans) / sum(spans)` from the
span counts. Log counts come from `log_rollup`. Metric reporting resources come from
`resource_rollup`. Alerts, the overview, anomaly detection, and dashboards use one shared package
so the definition cannot drift again.

The public `service_rollup` relation retains additive per-minute counts. The
disposable cache rebuilds them from the canonical span and log summaries.
The batch format stays at version 6.

## Alternatives

- **Store a mergeable sketch state** (DDSketch or ClickHouse-style
  `quantileState`) in `service_rollup` instead of deriving from the histogram.
  More storage and a second sketch to maintain, when the span histogram already
  carries the information.
- **Pick one of the three existing merges and apply it everywhere.** `avg` and
  `MAX` are both wrong; standardizing on a wrong merge is not acceptable.

## Risks

- The histogram's bin resolution sets percentile accuracy; confirm it meets the
  alerting and overview needs before removing the t-digest.
- Read-time percentile computation cost over long windows; bounded by the
  rollup grain and mitigated by the additive-partials proposal (0007).

## Implementation decisions

- Keep `service_rollup` for public panel SQL and service discovery, including
  metric-only service-minutes. Its additive columns are `spans`, `served_spans`,
  `error_spans` and `log_count`. The writer joins affected keys to the canonical
  span and log summaries in the same transaction. Cache versions 21 and 6
  rebuild this schema without changing Parquet format 6.
- For service latency, merge served spans across the entire selected group.
  Use all spans when the group contains only client or producer calls. Counts
  and error fractions include every span. Both alert windows group across
  namespaces by service. Detector baseline scatter uses the whole baseline's
  selected span population in each five-minute bin. Structured span queries
  share the interpolation and apply the panel's explicit filters to every measure.
- Preserve Overview's `metric_count` field as a window count of distinct
  reporting resource identities from the metrics rows of `resource_rollup`.
  The batch-level metric-name cache cannot answer a service-scoped time query.
- Existing alert thresholds may change because a true window quantile weights
  every observation. The scale-3 interpolation error is bounded by one bin
  (about 9.05%) relative to the observation at the requested rank. The old
  unweighted average can differ by more. Re-evaluate latency, error-rate and
  delta thresholds against representative windows.

## Research validation (2026-11-15)

A three-angle research pass (prior art, in-codebase fit, performance) was run
before build. Findings:

**Prior art.** Deriving percentiles at read from a summed, mergeable
exponential histogram is exactly how Prometheus native histograms
(`histogram_quantile`), Mimir, and the existing dashboards compute them. The
`span_rollup` histogram is already a scale-3 OTel exponential histogram
(`γ = 2^(1/8) ≈ 1.09051` per positive bucket; harmonic-midpoint bucket precision
`(γ-1)/(γ+1) ≈ 4.33%`). Under `rollupQuantileSQL`'s linear within-bucket
interpolation (`internal/query/rollup_compile.go:75-82`), positive quantile
estimates stay within the target rank's bucket `(L, γL]`, giving a worst-case
relative error of `[-8.30%, +9.05%]` (`1 - γ^-1` to `γ - 1`, bounded by
`γ - 1 ≈ 9.05%`) that holds *through merges* — i.e. it already has
DDSketch-class post-merge guarantees, so adding a separate
DDSketch/`quantileState` structure buys no new information. Averaging quantiles
(`avg(p95)`, alerts) and `MAX(p95)` (overview) are textbook-wrong; the fix
direction is unambiguously correct.

**Framing to tighten:** the bug is the stored *scalar* `p50_ms`/`p95_ms` (a
t-digest *result*), which is categorically non-mergeable. A t-digest *state*
would be mergeable but has no formal post-merge error bound (reported >100% tail
error after many merges), whereas the exponential histogram's bound holds through
merges — so "derive from the histogram" is the clearly superior option, not just
a convenient one. State `rollupQuantileSQL`'s `≤ 9.05%` (`2^(1/8) - 1`) scale-3
interpolation bound in the proposal and use it to answer the alert-migration
question: a threshold within one bucket width can flip, so a migration note is
required.

**Required for the shared helper (all surfaces must use it):**

1. **Apply the served-span kind filter** (`kind NOT IN CLIENT/PRODUCER`, with the
   COALESCE-to-all fallback) before merging, or every latency number silently
   changes and the "stream held open marks service unhealthy" fix regresses.
2. **Replicate the served-vs-all choice.** Today the overview prefers served
   buckets *per bucket*; a window-summed histogram can only choose served-only or
   all-span over the whole window. The helper needs both merges and a rule ("use
   served if served count > 0 over the window, else all") — close but not
   identical to today's per-bucket COALESCE. This is a deliberate, documented
   behavior change; decide it before building.
3. **Pin the bin-interpolation method** (match the OTel/Prometheus convention).
   Identical bins still disagree under different interpolation — this is the
   likeliest way the three-way disagreement returns.
4. Handle the **zero/empty bucket** and gaps, and ensure the histogram's total
   count equals the error-rate denominator (**count-base consistency**).

Also move both alert windows (previous and current) to the helper, and grep for
any remaining reader of `service_rollup.metric_count` before dropping it.

**Build readiness:** lowest risk of the three; read-side only, no format change,
a `rollup_schema_version` bump (rebuildable). Ship first — it also proves the
`span_rollup` histogram is the canonical input, de-risking 0007. Gate before
build: the item-2 behavior-change decision plus the accuracy A/B
(histogram-derived vs t-digest p95 on the same spans).
