# Browser tests

Install Go, Bun, just and Google Chrome, then run `just ui-deps` and
`just e2e-browsers`. The latter invokes the locked Playwright CLI to install its
bundled Chromium and required Linux OS libraries. CI does not run it: the MCP
specs and the catalog use the pinned Playwright image, which already holds both.
Linux may request sudo for OS packages. From `ui/host`, run `bun run e2e --help` for the pinned Playwright CLI.
The app matrix uses system Google Chrome. No AI provider key is
needed. Run `just e2e` from the repository root to rebuild the embedded SPA,
MCP App and `bin/pitot`, then run every surface. `just check` remains browser-free.

One config owns `ui/host/e2e/specs/`: `app/` contains the existing seeded-server
specs, `mcp/` checks the built MCP App through the official AppBridge, and
`visual/` contains screenshot assertions. Each spec imports the composed
`e2e/fixtures/test` runner; `just ui-boundaries-check` enforces this, and its
failure-injection tests run in `just script-tests` and `just check`.
`fixtures/` separates app sessions, browser faults, mock-host navigation,
accessibility scans and keyboard navigation. `data/` contains synthetic JSON;
`support/` contains shared helpers and their unit tests. Vitest still discovers
all `*.test.ts` there and excludes Playwright specs. Site recording helper tests
still run through the site's existing test commands.

The app projects are `app-1100-light`, `app-1100-dark`, `app-1440-light` and
`app-1440-dark`, each with one worker. Their shared `setup` dependency starts the
seeded backend once; global teardown stops it after dependent projects finish.
Rerunning setup in UI Mode stops owned instances before replacement. Each launch
has a unique identity, PID and private directory in a separate ownership registry;
readiness must match the spawned PID and identity. Teardown checks ownership before
signalling and removes every registered instance and its session/data directory,
including failed launches, even if shared readiness was overwritten.
Run ownership regressions without a browser using
`bun test e2e/support/app-lifecycle.test.ts` from `ui/host`;
`bun run test -- e2e/support` runs all support tests with the configured Vitest
environment.
MCP and visual projects have no setup dependency and never boot Pitot.

```sh
just e2e-browsers                # locked Chromium and its OS dependencies
just e2e                         # every surface, including performance
just e2e-mcp                     # recorded MCP App protocol and accessibility
just e2e-visual                  # screenshot comparisons on this platform
just e2e-ui                      # Playwright UI Mode
just e2e-update-snapshots         # accept local visual changes after review
just e2e-linux-baselines          # accept Linux visuals in the pinned CI image
just e2e e2e/specs/app/performance.spec.ts
```

The visual project covers the embedded analysis views and 15 product surfaces.
It compares the product at 1440×900 in light and dark and at 390×844 in light.
The product tests serve the production SPA, replay the catalog's fictional
API responses, fix the browser clock, and load the chart fonts before painting.
They use no screenshot masks.

Baselines live in
`ui/host/e2e/__screenshots__/visual/<platform>/<spec>/<name>.png`.
After an intentional visual change, run the comparison and review the actual
and diff images before refreshing the baselines.

- On macOS, run `just e2e-update-snapshots`. You can pass a spec path or
  `--grep` to update just the affected scenes. Run `just e2e-visual` to verify.
- For Linux, compare with `DOCKER_DEFAULT_PLATFORM=linux/amd64 just e2e-linux-visual`
  and refresh with `DOCKER_DEFAULT_PLATFORM=linux/amd64 just e2e-linux-baselines`.
  This uses the same pinned Chromium image, architecture and `--ipc=host` as CI,
  including on Apple Silicon. The recipe mounts the checkout and installs the
  locked UI dependencies in a separate container volume.

Review the PNG diff on both platforms before committing the updates. Pass
`--repeat-each 3` to each comparison recipe and require all repeats to pass.
In UI Mode, enable and run the `setup` project before app tests.
No Go build is needed for visual tests. `just e2e-image-check`
fails if the image's `/ms-playwright/.docker-info` driver version differs from
installed `@playwright/test`. CI uploads reports, results and any generated Linux
baselines. Missing Linux baselines fail the comparison and are available in the
artifact for review and acceptance; CI never silently accepts changed pixels.

The existing `app/screenshots.spec.ts` stays in app: it captures opt-in review
images and manifests, but has no screenshot assertions. Its
`PITOT_E2E_SCREENSHOTS` gate is unchanged.

## Recorded MCP host

`e2e/host/server.mjs` builds current `panels.html` with `vite.apps.config.ts`,
setting `PITOT_APPS_OUT` to a temporary directory, then builds the test host.
It serves only those production files on `127.0.0.1` port zero with
`Cache-Control: no-store`; Playwright captures `listening on <port>` into
`E2E_PORT`. SIGTERM closes the listener and removes build output. It never
changes the embedded HTML and adds no product route.

The mock host selects scenario/theme via query parameters and embeds the view
in an `allow-scripts` sandbox. AppBridge sends tool input and structured results
with a JSON text mirror, or cancellation, after initialization. A held result
checks loading; an unbridged scenario checks the SDK connection deadline with
Playwright's clock. Host context carries light/dark theme and inline display
mode. Recorded helper calls are matched by complete input; unrecorded calls,
resource reads, links and other requests fail loudly. The view currently requests
only server tools and size changes; the host can read the built panels resource.

To refresh recordings, build the server and run from the repository root:

```sh
just build
cd ui/host
bun e2e/host/record.ts
```

The recorder starts the same disposable `e2eseed` instance as app tests, calls
real MCP tools over its authenticated loopback connection, saves only synthetic
inputs/results to `e2e/data/mcp.json`, and cleans up. It rejects external-instance
configuration. It records overview health, topology, performance/Slow operations,
trace detail/correlated logs, log search, a custom panel, no-data guidance and a
tool error, plus refresh, variable, exemplar and trace helper results. Absolute recorded
windows keep assertions independent of the current clock. Credentials remain in
private temporary state and are never recorded.

MCP specs cover both themes, loading, every recorded view, no-data, errors,
cancellation, connection failure, serious/critical axe violations and keyboard
access to controls. Visual specs cover overview, performance and trace in both
themes. These tests do not cover real ChatGPT/Claude host integration, remote
MCP/OAuth handshakes, live telemetry, AI answers, arbitrary helper input, mobile
layouts or every visual state. App specs retain real-server and handcrafted
fragment coverage below.

## Seeded backend lifecycle

Setup creates a disposable loopback server, first administrator and near-now
deterministic OTLP protobuf traces and logs. Teardown stops the server and removes
its data and temporary credentials. `PITOT_E2E_BINARY` can select another built
server; `PITOT_E2E_SEED_BINARY` can select a prebuilt seed command. Both paths are
runtime values; otherwise the seed runs through `scripts/with-duckdb.sh`.
Setup polls `/readyz` before creating the administrator within its 30-second
start budget, then retries data readiness for 90 seconds, requiring span and log
counts, six service nodes and a topology edge. Timeouts include the last cause.
SIGINT and SIGTERM stop the server, remove the temporary directory and re-raise
the signal. Server and seed output stays in private temporary files; setup
failures print their last 50 lines with tokens and cookies redacted before cleanup.

The suite covers all fifteen visualizations, terminal states, panel/header
geometry, service-map clipping and font sizes, and five Go-generated chat
fragments in sandboxed MCP app iframes. It checks 1100 and 1440 pixel widths in
light and dark themes and rejects every browser error or console warning/error.
Seeded panels must be `ok`; none are intentionally empty. Charts must name their
panel and show populated series or rows, and the gauge must have a numeric value.
The dashboard checks topology edge paths and a checkout deploy annotation's HTML
tooltip text without reading canvas pixels. Fragment height is capped at 2000
pixels to match the host, and messages must stop for five seconds after the first
settled frame. CI pins Node 26.14.0 and limits the job to 15 minutes. It runs the same recipe on
pull requests and pushes. Failures write `ui/host/playwright-report/index.html`
and retain failure screenshots and first-retry traces in `ui/host/test-results/`; both directories are
ignored by git. CI uploads available browser evidence after every run.

For browser-free discovery, run `bun run e2e --list` in `ui/host`.
`bun run test` runs unit tests and excludes Playwright specs.

## Dashboard performance measurements

Correct rendering and fast rendering need separate evidence. The checked-in
smoke suite verifies populated panels, geometry and bounded fragments. A
separate performance spec records twenty navigation-to-paint samples
per theme for a twelve-panel, 24-hour fixture and enforces a calibrated
1800 ms p95 ceiling in CI. The local representative-data target remains
1500 ms. A passing native-engine
correctness test is not a timing measurement either.

For a performance run, use a disposable instance with a recorded telemetry
snapshot and a twelve-panel dashboard over an absolute 24-hour window. Record
the candidate source identity, native engine version, platform, memory cap,
query connections, dataset bounds and row/file/byte counts. Keep cold and warm
samples separate and preserve the dashboard spec and variable values.

Measure at least twenty full-dashboard samples, from navigation or refresh to
the last visible panel being painted with its real result. Include requests,
retries and variable resolution in that duration. A completed HTTP response or
a hidden panel does not establish a completed render. Report nearest-rank p95
against the local target of **1500 ms** for the twelve-panel view. CI runner
timings and any calibrated CI ceiling must be reported separately.

For individual panels, collect at least one hundred warm executions per query
shape against the same snapshot and report p95 against **500 ms**. Cover the
headline totals, grouped latency/error measures, time series and logs actually
used by the dashboard. Retain failures and timeout counts alongside latency; do not
make a slow or failed run disappear by retrying until it passes. These targets
are acceptance criteria, not guarantees for arbitrary telemetry volumes.

The executor uses per-batch minute summaries for supported span/log aggregates,
filters and dimensions; other shapes read raw telemetry. The disposable trace
read cache stores completed-batch candidates and parts. Service maps combine
analytical rollups with a raw client-span query for external peers. That query
materializes the filtered client projection once for reuse by peer and edge
aggregates; its child-span and observed-service checks also read spans. Health
panels read the published service and span summaries. Endpoint, receiver and
edge summaries have separate watermark lag. Histogram quantiles are approximate. Do not assume those rollups answer arbitrary raw counts,
rates or quantiles exactly, or report every dashboard query as cached.

`just readbench-check` compiles the opt-in native read harness in CI without
running its large fixtures. Run the local executor microbenchmark explicitly:

```sh
rtk bash scripts/with-duckdb.sh go test ./internal/query -tags=readbench \
  -run '^$' -bench '^BenchmarkPanelQueries24Hours$' -benchtime=100x -count=1 -v
```

Without the `readbench` build tag this selection runs no benchmarks. The default
generated fixture is regression data, not capacity evidence. Representative
replay uses `PITOT_PANEL_BENCH_DATA_DIR` and must pass format-6 verification.
Executor measurements exclude browser paint and sustained external ingest;
record result-cache policy and analytical warmup with their results.

An opt-in mixed-load probe exercises the Executor while ingestion, analytical
rollups, completed-batch caching, compaction and maintenance run concurrently:

```sh
rtk env PITOT_MIXED_READ=1 PITOT_MIXED_RATE=40 PITOT_MIXED_SCALE=4 \
  PITOT_MIXED_SEED_STATE=settled \
  bash scripts/with-duckdb.sh go test ./internal/query -tags=readbench \
  -run '^TestMixedReadLoad$' -count=1 -timeout=3m -v
```

Use `PITOT_MIXED_SEED_STATE=backlog` to include initial compaction catch-up.
Freeze `PITOT_MIXED_END` to the same in-retention UTC RFC3339 timestamp for paired
runs. The default probe lasts 15 seconds; `PITOT_MIXED_DURATION` accepts up to
five minutes. A 90-second run at 40 requests/sec offers 1,200 requests per kind,
allowing p99 reporting when at least 1,000 complete successfully. These remain
local synthetic measurements, not a sustained production capacity qualification.
Its rate counts user requests, including multi-panel requests, whereas ingest
rates count telemetry records. Report missed arrivals and backend refusals
alongside latency; a completed probe does not by itself qualify RSS, debt or
freshness. See [the read-performance investigation](proposals/0006-read-performance.md).

The separate `filebench` experiment compares the complete bound trace-ranking
query across candidate expressions and materialization policies:

```sh
rtk bash scripts/with-duckdb.sh go test ./internal/engine -tags=filebench \
  -run '^TestTraceCandidateWindowPlanComparisonBenchmark$' -count=1 -v
```

It checks rankings against raw spans before collecting interleaved warm samples
on one pinned file snapshot. Its timings exclude binding and user-interface work.

The native tests exercise whole-window totals, bounded newest buckets
and width-aware 24-hour bucket selection:

```sh
just test ./internal/query -run 'TestGaugeTotalsMatchStat|TestBudgetKeepsCompleteNewestBuckets|TestWidthAwareCellBuckets'
```

Use the pinned engine wrapper through `just test`, with the workspace's offline
Go cache/temp environment configured. Those small fixtures verify semantics and
budgets; they do not replace the representative performance run. Keep actual
measurements and limitations with the milestone's verification records, outside
the repository.

## Dashboard accessibility verification

Run the browser-free host tests and type checks from `ui/host`:

```sh
bun run test
bun run lint
```

The theme, chart-unit and row-formatting tests check semantic text and
mark contrast in both schemes. Keyboard tests cover dashboard focus, chart
navigation, range cancellation, full-screen and shortcut preferences. The exact
palette-order test preserves six categorical colour slots; its name alone does
not prove colour-vision-deficiency separation. The checked-in suite runs axe-core
WCAG AA scans; it has no automated CVD validator.

For an accessibility review, inspect dashboard and chat panels in both themes
at both smoke widths. Tab through controls and charts; exercise arrows, Enter,
Shift+Left/Right, Cancel, Escape and full-screen return focus. Check the
single-key shortcut switch, typing/menu/dialog exceptions and error inspection
in Data, including an error longer than its Chart preview. Review populated,
empty, failed, stale and truncated states.

Check that accessible names contain the visible labels of trace links, service-map
nodes, filter chips, flame-graph spans and the account menu. Service-map node names
must also include health; full trace IDs and service details remain available in
titles.

Assess WCAG AA text contrast and chart marks against their actual surfaces.
Check all six ordered categorical colours plus Other under colour-vision
deficiency simulation. Browser accessibility scans cannot read canvas text, so
supplement any scan with compiler/token assertions and screenshots.
CI runs the performance spec (`just e2e e2e/specs/app/performance.spec.ts`) in its own job and
the rest with `PITOT_E2E_SKIP_PERFORMANCE=1`. `just e2e` runs the axe-core AA scan of dashboards and chat panels in both
themes; `PITOT_E2E_SCREENSHOTS=1 just e2e` also captures every panel type in
both themes and states for review under `ui/host/test-results/`. Record the
scanner or simulation method and version, findings and manual review results;
an unrun or inconclusive check is not an accessibility pass.

## Agent dashboard benchmark

The evaluation runner tests scoring and transport offline without a provider:

```sh
bun test scripts/dashboard-eval
bun scripts/dashboard-eval/main.ts --mock --no-output
just dashboard-eval-generate-check
```

The mock exercises ten saves and five consecutive edits with synthetic usage.
It is $0 fixture evidence, not an agent-quality or real-data performance result.
The generated server-response fixtures remain generator-owned.

For a real benchmark, the controller supplies private prompts, exact edit
expectations, a fresh replay manifest, authenticated runtime inputs and one
retained cost ledger. Follow [the runner's input and metering instructions](../scripts/dashboard-eval/README.md).
The benchmark requires ten completed dashboard saves, executed checks for every
saved panel, no final invalid spec, median save latency at most 45 seconds and
five exact edits that preserve unrelated authored fields. Save receipts must
identify the immutable versions being scored; reading the latest dashboard is
not a substitute.

Holdout uses explicit dashboard/answer intent denominators instead of the fixed
ten-save/five-edit benchmark. Optional paired judging needs both judge keys and
shares the authoring ledger; missing keys produce an explicit skip and no quality
pass. Keep sealed inputs and their detailed outputs outside the worktree and
do not use them to tune the candidate. The runner exits **0** for a complete pass,
**1** for a measured failure and **2** for invalid, incomplete or budget-blocked
evidence. Unknown cost stops further paid calls pending settlement.

## Documentation checks

Dashboard workflow prose lives in
`site/src/content/docs/docs/guides/dashboards.mdx`. HTTP, MCP and role references
are generated from the server; change their generator sources when necessary,
then regenerate and check:

```sh
just docs-generate
just docs-generate-check
just test ./cmd/pitot-docgen
```

With site dependencies installed, run `npm run build` from `site/`
to check the sidebar, compile pages and run its table, social-card, canonical
and benchmark guards. `just site-build` also installs site
dependencies; use the installed build directly when dependency installation is
outside the verification environment's scope. Neither command publishes the site.

Refresh the README's light and dark System overview captures with `just landing-captures` (real seeded server and local Chrome). To capture an existing instance, set `PITOT_LANDING_BASE_URL` to its URL and `PITOT_LANDING_SESSION_COOKIE` to a `name=value` session cookie before running the same command; no server starts and no data is seeded.

To record chat and dashboard clips, set `PITOT_LANDING_RECORDINGS=1` and the external-instance variables above, then run `bun run e2e e2e/specs/app/landing-recordings.spec.ts --project=app-1440-light --project=app-1440-dark` from `ui/host`. Follow [landing-recordings.md](../site/scripts/landing-recordings.md) to encode and upload them.

## Canon style guards

`just ui-lint` and `just check` run the Canon style guards. Use theme style
props or token-backed CSS for colour, typography, spacing and borders. Use font
roles, sentence case and theme colours. Use `Timestamp` or code components for
data values. The `data-mono` marker is reserved for data in approved components.

Inline layout values are allowed for chart dimensions, grid placement and
virtualized row offsets because they depend on the measured container or scroll
position. The service map also computes type size, spacing and border widths as
it zooms so the painted labels fit the measured cards. Its status glyph takes
the graph's resolved chart colour and its edge fade follows the viewport.
These exceptions have line-level reasons in the renderer. The stat unit is
0.6 times its parent numeral. The wordmark keeps its 15, 18 and 22 px sizes to
match the three sizes of the mark. Unit-test colour and font-size fixtures supply
independent inputs and expected outputs. Theme and chart palette
values live in `ui/tokens.ts`, `ui/theme.ts` and `ui/chart.ts`.

## Local product catalog

Run `just design` to review the product at `http://127.0.0.1:6706`.
Use `just design 6707` for another port. Storybook is local review only, never
published. The Docs tab shows every state in each entry; pages and flows have
separate 800px iframes. Review light and dark at 1280×800 (the recording size)
and 1024×768 using the toolbar.

- `just design-check` runs every story and play in headless Chromium, in both
  schemes at both widths. Install the locked browser with `just e2e-browsers`
  first. The shared `@labstack/design` checks cover text geometry, control and
  row alignment, focus order, and overlay containment. Accessibility errors,
  covered scrollbars, and unexpected API requests also fail the catalog.
- CI runs the catalog in its own job, in the pinned Playwright image;
  `just check` stays browser-free. The check uses one worker, no file
  parallelism, and a 60-second story timeout to remain runnable on shared
  machines.
- From `ui/host`, `bun run design-build` checks the static catalog build. Its
  ignored `storybook-static/` output is for local inspection only.
- `bun run test` keeps the unit suite in `vitest.unit.config.ts`. The standard
  `vitest.config.ts` owns only the catalog.

`Pages` uses the shipping route tree, shell, auth gate, query client, and screens
with memory history. Explore, Logs, Traces, and Alerts have full-page stories
in the same light/dark matrix. Explore includes PitotQL fix-its and per-panel
validation diagnostics in both editors. Dashboard and receipt states show invalid
panels alongside successful siblings and a corrected save. Settings includes
chat-disabled and token-creation states with a fictional `foi_` token.
The dashboard index opens the default dashboard when one
exists; an empty workspace shows its creation prompt. `Flows/Ask a question`
and `Flows/Ask chat for a dashboard` contain independently reproducible stages
and complete interactions through the real SSE client. Select the interactive
story canvas to replay the typing and focus steps; Docs does not autoplay plays.

For landing clips, select **Stream pace → Recording** in the Storybook toolbar
before replaying a flow: mocked tool calls take 1.5 seconds and text streams at
about 31 characters per second; catalog checks default to **Fast**.

Typed fixtures use fictional checkout, cart, accounting, and payment telemetry,
fixed timestamps and generated IDs. A fresh fetch service per story responds
only to listed API and MCP operations, records unexpected calls, and cancels
streams and timers during cleanup. Storage is mocked in memory per story.
No backend, provider, email, or persistent store is contacted.

The inline analysis stories use the shipping sandboxed `MCPAppFrame` and
AppBridge. Every design command first runs the shipping `vite.apps.config.ts`
build into an ignored dependency cache. Storybook serves that fresh `panels.html`
under `/catalog-apps`; the mocked MCP `resources/read` returns those exact bytes.
This leaves the committed app assets untouched and keeps the catalog current.
No alternate iframe markup or app transport is introduced.
The sandbox has an opaque origin, so parent-document accessibility and text
checks cannot inspect its contents. `Embedded/Analysis views` renders the same
shipping `FragmentView` directly to check health, latency, and service-map
content; the browser MCP suite continues to check the built iframe itself.

Keep stories and fixtures under their existing catalog locations. Both production
Vite builds reject any runtime import of `src/catalog`, `.storybook`, or a story
file. Knip excludes those local review inputs from its production analysis.

Catalog surfaces have no accessibility exceptions; every story uses the
standard rules.
Nested main landmarks, panel loading labels, Settings links and unnamed alert
actions headers no longer need exceptions. Chromium validation must run on a host
that permits the browser's Mach port registration.

## PitotQL performance checks

The PitotQL tests always enforce allocation ceilings and bounded parser/renderer
work. Wall-clock acceptance is opt-in: run `just pitotql-perf`, or set
`PITOT_TEST_LATENCY=1` when running the PitotQL tests through
`scripts/with-duckdb.sh`. Use an uninstrumented build for timing; race builds
still check deterministic work bounds but skip wall-clock assertions.
