# Design proposals

A proposal describes a significant change before it is built: what it does,
why, and what was considered instead. Write one when a change adds or changes
a product capability, a public contract (HTTP, MCP, configuration, storage
format), or a cross-cutting design. Small fixes and refactors do not need one.

Proposals are numbered in order: `NNNN-short-slug.md`. Keep the number and file
name when the status changes, so links stay stable.

## Template

```markdown
# Title

Status: Draft | Accepted | Implemented | Superseded by NNNN
Date: YYYY-MM-DD
Pull request: #NNN

## Summary
## Motivation
## Goals and non-goals
## Design
## Alternatives
## Risks
## Open questions
```

Earlier proposals predate the template and keep their original structure.

## Index

| # | Proposal | Status |
|---|---|---|
| 0001 | [Logged-in UI: shell, chat pane, native widgets, sign-in code step](0001-logged-in-ui-shell.md) | Implemented |
| 0002 | [Agent-built dashboards](0002-agent-dashboards.md) | Implemented |
| 0003 | [Milestone 5: correct metrics and the system page](0003-agent-dashboards-m5.md) | Implemented |
| 0004 | [Full UI without an LLM key, and PitotQL](0004-pitotql.md) | Accepted |
| 0005 | [Dedicated attribute columns and batch format 5](0005-dedicated-attribute-columns.md) | Accepted |
| 0006 | [Read performance under sustained ingest](0006-read-performance.md) | Draft |
| 0007 | [Additive per-batch rollup aggregates](0007-additive-rollup-aggregates.md) | Phase 1 implemented |
| 0008 | [Mergeable latency sketch and derived service rollup](0008-mergeable-latency-sketch.md) | Implemented |
| 0009 | [Manifest catalog, write-ahead log, and parallel compaction](0009-manifest-catalog-wal-compaction.md) | Draft |
| 0010 | [Result-cache key normalization and an extent cache](0010-result-cache-extent-key.md) | Accepted |
| 0011 | [One cost-aware admission layer at the engine boundary](0011-engine-admission-classes.md) | Accepted |
| 0012 | [Bounded trace ranking for drill-down](0012-bounded-trace-ranking.md) | Implemented |
| 0013 | [Indexed trace logs](0013-log-trace-lookup.md) | Implemented |
| 0014 | [Bounds for OTLP client timestamps](0014-ingest-timestamp-bounds.md) | Implemented |

Settled decisions that a proposal leads to are recorded in [../adr](../adr/README.md).
