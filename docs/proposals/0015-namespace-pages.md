# Namespace and service pages

Status: Accepted
Date: 2026-12-12
Pull request: TBD

## Summary

Give OpenTelemetry namespaces and services generated pages. The namespace
index becomes the product home and lists up to 500 namespaces. Rebuild the
left rail so navigation stays visible. Remove service search that starts an AI
chat, the seeded "System overview" default dashboard, the duplicate sidebar
search, and hand-built per-namespace dashboards. Ship only when three
independent agent reviewers each score the result 8/10 or higher.

## Motivation

The 2026-12-11 UI/UX audit of pitot.labstack.com found:

- No service page. A service link starts an AI chat that spends model calls and
  saves a dashboard (audit F-01).
- Service identity drops the namespace: `monk/server` and `orbit/server` both
  render as `server` (F-03).
- The same error rate showed as 1.55%, 1.60% and 1.62% on one page, and chat
  said "under 1%" (F-02).
- Two ⌘K entry points, neither a command palette (F-08).
- Navigation IA: empty Chats first, no Services entry, test dashboards (F-12).

Operators run several namespaces (monk, orbit today, more later). Today the
only per-namespace view is a hand-built dashboard, which does not scale and
drifts. The left rail scrolls as one block, so Explore, Logs and Traces scroll
out of view with a visible scrollbar; Linear, Slack, Grafana, Datadog and
Vercel pin primary navigation and scroll only lists.

## Goals and non-goals

Goals

1. One index listing up to 500 namespaces with health and RED numbers. The
   index indicates when the window contains more namespaces than it can show.
2. One generated home page per namespace and one per service, identical in
   layout for every namespace, with no setup.
3. One definition per metric, shared by index, pages, health and the MCP
   overview tools, so the same number never differs between surfaces.
4. Primary navigation always visible; only list sections scroll.
5. A command palette as the single search entry point.
6. Independent reviewer score of 8/10 or higher from each of three reviewers.

Non-goals

- Per-namespace access control or tenancy.
- Renaming or merging namespaces.
- New storage format or query engine work.
- Logs histogram and facets, trace duration distribution, alert-from-panel and
  span error summary (audit F-04 to F-07). They are the next proposal; this one
  only links into Logs and Traces with the namespace filter applied.

Anti-goals (a failure even if it works)

- Viewing a page starts an AI run or saves anything.
- A per-namespace copy of a dashboard spec stored per user.
- A second panel renderer or query path.
- Two surfaces showing different values for the same metric and window.

## Design

### Routes and API

UI routes:

- `/` redirects to `/namespaces`.
- `/namespaces`: index.
- `/namespaces/{namespace}`: namespace home.
- `/namespaces/{namespace}/services/{service}`: service page.

Ingest assigns telemetry without `service.namespace` to
`PITOT_DEFAULT_NAMESPACE` (normally `default`). The pages use the namespace
stored in the rollups. Telemetry that inherited the default and telemetry that
explicitly named it share a page, including in existing rollups. An explicitly
named `_` is an ordinary namespace. Encode namespace and service names as URL
path segments by prefixing each percent-encoded name with `~`. Split the URL
into segments before decoding a name, then strip its first `~` and decode the
remainder. Names like `.` and `..` become `~.` and `~..`, so URL normalization
keeps their segments.

The namespace-page delivery step updates the SPA fallback to match the
encoded namespace and service routes before checking for file extensions.
A direct request for `/namespaces/~shop/services/~api.v1` serves the app.
Missing static assets still return 404.

API (follows AGENTS.md naming; read views use GET):

- `GET /api/namespaces` returns `namespaces: [{namespace, services, signals,
  health, requests, request_error_rate, p95_ms, versions, last_seen}]` for the
  request window (`from`, `to`). Unpaginated, capped at 500 with
  `truncated: true` when cut.
- `GET /api/namespaces/{namespace}` returns the namespace summary plus the
  generated page spec (panels in the existing dashboard v1 spec format).
- `GET /api/namespaces/{namespace}/services/{service}` returns the service
  summary plus its generated page spec.

Specs are generated in Go from code templates (`internal/namespace`), not
stored. Panels run through the existing `POST /api/queries/run` and render with
the existing panel renderer. No new query path.

### Shared metric definitions

A single Go module defines, for a namespace/service scope and window:

- Requests: served spans, meaning every span kind except CLIENT and PRODUCER
  (the existing `rollupsql.Served` predicate).
- Request errors: share of served spans with status Error. Label everywhere:
  "Request errors".
- p95 request latency: the served histogram quantile from
  `rollupsql.NamespaceServiceWindow`. The helper retains its outbound latency
  fallback for callers that read all-span latency. The observability overview
  query emits a null request p95 for services with zero requests. The health
  panel, service map nodes, and MCP `get_overview` and `get_service_topology`
  use that value. The namespace index and generated pages follow the same
  rule. For a namespace p95, sum the counts in each served latency histogram
  bin across its services, then calculate the quantile from those merged bins.
  The MCP `get_service_performance` latency series includes only intervals
  with served spans.
- Health: `classify(request error rate, p95)` with the existing thresholds
  (degraded at 1% or 750 ms, unhealthy at 5% or 2000 ms).
- Identity: every summary is keyed by `(namespace, service)`; no read groups by
  service alone.

Long-lived operations (decided): `span_rollup` has no operation dimension, so
excluding streams from p95 and health would need a new rollup and read-cache
version, with measured cost. That is out of scope (non-goal: no storage work).
Pages instead show a "Long-lived operations" notice, listing operations whose
p50 in the window exceeds 60 s with their share of requests, read from raw spans
with a bounded query (limit 10). The numbers stay honest and the reader sees why
p95 is high. A follow-up proposal may add an operation rollup.

The index, pages, health panel and MCP `get_overview` and
`get_service_performance` use this module. Existing call sites that compute
these numbers another way are deleted.

Scope of "one definition" (decided): it also covers the alert engine's CEL
variables (`error_rate`, `p95`, `error_rate_delta`, `p95_delta` in
`internal/alert`), the anomaly detector (`internal/intelligence/detector.go`),
dashboard rollups (`internal/engine/dashboard_rollup.go`) and the health and
service_map rollup panels (`internal/query/rollup_panels.go`). The shared
definition replaces `rollupsql.ErrorRate` at its source, so every caller moves
together. Existing alert rules evaluate against the new definition. A scope
with no served spans reports zero requests and null request error rate and p95.
The alert engine skips a rule when any variable it reads is null. A rule
without `call_error_rate` also requires a non-null `error_rate`. It skips scopes
with no served spans, including outbound-only services that emit logs. Rules
that read `call_error_rate` can evaluate outbound-only services if they require
no served-span metrics. `call_error_rate` measures the share of CLIENT and
PRODUCER spans with error status. Missing data resets pending holds. Firing
alerts stay open until the required data returns.

HTTP 4xx (decided): span status is the source of truth. OpenTelemetry HTTP
semantic conventions leave server spans with 4xx responses unset, so no rule is
enforced and no rollup gains an HTTP status column. The HTTP status breakdown on
pages reads the typed `http.response.status_code` column from spans directly.

### Namespace index

```
Namespaces                                        Last 6 hours ▾
┌──────────┬──────────┬──────────┬───────────┬─────────┬──────────┐
│ ● monk   │ 2 svc    │ 1,088 ▁▃▅│ 1.1% errs │ 661 ms  │ 2026.12.7│
│ ● orbit  │ 1 svc    │   205 ▁▁▃│ 0.0%      │ 794 ms  │ 2026.12.69│
└──────────┴──────────┴──────────┴───────────┴─────────┴──────────┘
```

Sorted unhealthy first, then by requests. Namespaces with logs or metrics but
no spans still appear, with request columns shown as "—" and their signal
counts. Empty state: "No telemetry yet" with the Settings ingest link.

### Namespace home

```
monk                   2 services · 2026.12.7 · ● Degraded      Ask AI ▸
[Requests] [Request errors] [p95 latency] [Error logs]
Services: server ▁▃▂▅ 1.1% 661 ms 2026.12.7 │ tape ▁▁▂▁ 0% 4.9 s 2026.12.2
Latency heatmap (deploy markers)  │ Slowest and failing operations
Warning and error log patterns    │ Slowest failing traces
Long-lived operations notice (only when present)
```

"Ask AI" opens a new chat scoped to the namespace only when clicked and saves
nothing. Panels with no rows collapse to one line ("No errors in this window")
instead of an empty card. Every chart has deploy markers. Links open Logs and
Traces with `namespace` (and `service`) filters applied.

### Service page

Same header and KPI row for one service, then: requests and errors over time,
latency heatmap, operations table (route or span name, requests, errors, p95),
HTTP status mix when HTTP spans exist, callers and callees from edge rollups,
warning/error log patterns, recent logs, slowest failing traces, versions with
first/last seen.

### Page chrome

Generated pages show panels without Chart/Data/Spec toggles; those move to the
panel ⋯ menu (also on dashboards). Panel subtitles do not print the renderer
type. These pages have a time picker and refresh but no Edit layout or History.

### Left rail

```
pitot
+ New chat
─────────────── (pinned)
Namespaces  2
  monk  ●
  orbit ●
  All namespaces
Explore · Logs · Traces · Dashboards · Alerts
─────────────── (scrolls only when long)
Recent: chats and dashboards
─────────────── (pinned)
Settings
```

Pinned header, primary nav and footer; only "Recent" scrolls, with the
scrollbar shown on hover. Namespaces list shows up to 8 by activity, then
"All namespaces". Rows use the library `NavItem`.

### Command palette

⌘K opens one palette (pages, namespaces, `namespace/service`, dashboards,
chats, a pasted trace ID opens that trace, actions such as New chat and New
alert rule). The header Search button opens it. The sidebar search input is
removed.

### Namespace filter elsewhere

Logs, Traces and Explore gain a Namespace filter next to Service, read from and
written to the URL. Service names display as `namespace/service` wherever two
namespaces share a service name.

### Design references and decisions

Visual tokens come from `@labstack/ui` (Canon); no new palette, type or
radius. References inform structure, density and interaction only (Refero
screen research, 2026-12-12).

| Decision | Source | Rule kept | Why |
|---|---|---|---|
| Index rows: name with a muted second line (`2 services · 2026.12.7`); request count with error share stacked beneath it | Laravel Cloud environments table | One row per scope, two text lines, no card per row | Fuses identity and health into one scan line (G-P #3) |
| Status-code breakdown appears in a popover on hover of the request cell, not as a column | Laravel Cloud deployment health popover | Detail on demand | Keeps the index to five columns |
| Calm empty states that say what is fine ("No errors in this window") | Laravel Cloud "No active alerts" cards | One line, no illustration | On-call reads absence as signal |
| KPI strip of four numbers above charts; summary number fused with its top-5 breakdown beside the chart | Stellate metrics summary card and operation drawer | Numbers before charts; breakdown next to its total | Answers "how much and where" in one block |
| Operation row opens a right drawer with its own KPI strip, chart and details, not a new page | Stellate operation drawer | Drawer keeps page context | Matches Pitot's trace drawer pattern |
| Rail: pinned workspace header and footer; collapsible sections ("Namespaces" like Linear's "Your teams") with a namespace expanding to its services; 28 px rows; no visible scrollbar at rest | Linear sidebar | Section labels with carets; nested items indented once | Fixes the rail scroll and makes every namespace one click away |
| Page header is a breadcrumb switcher `namespace › service`; each segment opens a two-column picker (namespaces left, that namespace's services right) | Stellate org › service switcher | Scope lives in the header, one click to switch | Moves between namespaces without the index |
| Under the title, one bordered status strip: Health, Services, Version, Last deploy, Signals (spans, logs, metrics present) | Fingerprint overview status strip | Five labelled fields in one row, value under label | States the namespace's condition before any chart |
| Errors chart has its class breakdown beside it: span errors, HTTP 5xx, HTTP 4xx (4xx shown but never counted as errors) | Stellate errors view | Classes with count and share next to the chart | Explains 401 volume without calling it failure |
| Palette: scope chip for the current namespace at the top; grouped results with counts; footer key hints | Stellate command palette, Runey palette | Groups, scope chip, key hints | One search that understands namespace context |

Rejected: Stellate's separate filter column (Pitot filters stay in the URL bar
and header), Laravel's centered narrow page width (on-call pages use full
width), Linear's dense issue list styling for metric tables (keep
`@labstack/ui` table density).

### Removed (no fallback)

- `onInvestigateService` and any path where a service link starts a chat.
- The sidebar search box.
- `DefaultSpec` seeding and the `is_default` dashboard concept, with a new Goose
  migration; existing "System overview" rows remain ordinary user dashboards.
- The hand-built Monk and Orbit dashboards on pitot.labstack.com, deleted with
  the owner's confirmation after the pages ship.
- CSS, tests and stories for the removed parts.

### Quality gate

Seed a local build (extend the e2e seed) with at least four namespaces: a
healthy one, an error-heavy one, one with long-lived streams and one with logs
only, plus a service name shared by two namespaces. Capture each new page and
the rail at 1440x900 and 400x860, in dark and light.

Three reviewers from three different model families score each page. No
reviewer session wrote or saw the implementation or this proposal's reasoning;
each gets only the screenshots, the rubric and the peer references. At most one
reviewer may come from the implementing model's family, and it runs as a fresh
session. They score each page 0 to 10 against a fixed rubric: task clarity for on-call
triage, visual hierarchy, consistency of numbers and names, density and empty
states, accessibility basics visible in screenshots, and parity with Datadog
and Grafana service pages. Ship when every reviewer gives 8 or more overall and
no page scores below 7. Fix and rescore up to four rounds; report the scores
in the pull request.

### Delivery

1. Shared metric definitions moved to the source (alerts, detector, rollups,
   MCP tools follow).
2. Namespaces API, index, namespace home and service page.
3. Rail, command palette and header switcher; service links open service
   pages; service-to-chat and the sidebar search are removed in the same pull
   request, so no build lacks a way to reach a service.
4. Namespace filters in Logs, Traces and Explore; `DefaultSpec` and
   `is_default` removal with its migration; docs (`just docs-generate`).

Each step is its own pull request after the UI library upgrade merges. Every
pull request gets one fresh reviewer scoring the surfaces it touches (must be
8 or more); the full three-reviewer gate runs on the result of step 4. No
release tag is cut from main until step 4 merges and passes the full gate.

## Alternatives

- A dashboard per namespace, created automatically. Cheaper, but stores a copy
  per user that drifts, carries dashboard chrome, and leaves no service page.
- Namespace as a global header scope with existing pages filtered. Fewer
  routes, but no place to compare namespaces or land on one.

## Risks

- Services with long-lived streams keep a high p95 and may grade unhealthy.
  Mitigation: the long-lived notice names the cause; an operation rollup is the
  follow-up.
- Index cost with many namespaces: served from rollups; capped at 500.
- Removing `is_default` changes the dashboard API shape; clients and MCP tools
  update together.

## Open questions

None for the owner. Builder calls are marked in the text.
