package query

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/engine/querytest"
	"github.com/labstack/pitot/internal/observability"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/telemetry"
)

func TestHealthPanelSeparatesNamespaces(t *testing.T) {
	engine, repo := newTestEngine(t)
	at := fixtureStart
	querytest.CommitSpans(t, repo, at, "monk", "server", "SPAN_KIND_SERVER", 100, 1, 20)
	querytest.CommitSpans(t, repo, at, "orbit", "server", "SPAN_KIND_SERVER", 100, 0, 20)
	e := NewExecutor(engine, 30)
	e.SetRollupReader(observability.New(engine, engine, 30))
	e.now = func() time.Time { return at.Add(time.Hour) }
	d := Dashboard{Name: "Health", Time: Time{Range: "1h"}, Panels: []Panel{
		{ID: "health", Title: "Health", Viz: "health", Query: &Spec{From: "spans"}},
	}}
	got, err := e.Run(t.Context(), RunRequest{Dashboard: d})
	if err != nil || len(got) != 1 || got[0].Frame == nil {
		t.Fatalf("health panel: %+v, %v", got, err)
	}
	f := got[0].Frame
	for i, c := range f.Columns {
		if c.Name == "namespace" && reflect.DeepEqual(f.Values[i], []any{"monk", "orbit"}) &&
			reflect.DeepEqual(f.Values[0], []any{"server", "server"}) {
			return
		}
	}
	t.Fatalf("health panel did not list monk/server and orbit/server: %+v", f)
}

func TestRollupPanelsReuseServices(t *testing.T) {
	engine, repo := newTestEngine(t)
	at := fixtureStart
	querytest.CommitSpans(t, repo, at, "shop", "checkout", "", 10, 1, 100)
	querytest.CommitSpans(t, repo, at, "shop", "payment", "", 20, 0, 40)
	_, err := engine.DB.Exec(`INSERT INTO edge_rollup(namespace,bucket,caller,callee,calls,avg_ms,error_rate,edge_type) VALUES ('shop',?,'checkout','payment',10,20,.1,'call')`, at)
	if err != nil {
		t.Fatal(err)
	}
	reader := observability.New(engine, engine, 30)
	e := NewExecutor(engine, 30)
	e.SetRollupReader(reader)
	e.now = func() time.Time { return fixtureStart.Add(time.Hour) }
	d := Dashboard{Name: "Overview", Time: Time{Range: "1h"}, Panels: []Panel{
		{ID: "health", Title: "Health", Viz: "health", Query: &Spec{From: "spans", Where: []string{"namespace = 'shop'"}}},
		{ID: "map", Title: "Map", Viz: "service_map", Query: &Spec{From: "spans", Where: []string{"namespace = 'shop'"}}},
	}}
	got, err := e.Run(t.Context(), RunRequest{Dashboard: d})
	if err != nil {
		t.Fatal(err)
	}
	overview, err := reader.Overview(t.Context(), observability.Scope{Namespace: "shop", Start: at, End: at.Add(time.Hour)}, 400)
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Status != "ok" || got[0].Frame.Rows != len(overview.Services) || got[0].Frame.Values[3][0].(float64) != 10 {
		t.Fatalf("overview frame: %+v", got[0])
	}
	if got[1].Status != "ok" || got[1].Frame.Rows != 3 || got[1].Frame.Values[7][2].(float64) != 10 {
		t.Fatalf("edges: %+v", got[1])
	}
	if got[1].Frame.Columns[9].Name != "p95_ms" || got[1].Frame.Values[9][0] != *overview.Services[0].P95MS || got[1].Frame.Values[6][0] != nil || got[1].Frame.Values[9][2] != nil || got[1].Frame.Values[6][2] != float64(20) {
		t.Fatalf("mixed node/edge latency semantics: %+v", got[1].Frame)
	}
	d.Panels[0].Query.Where = []string{"namespace = 'missing'"}
	d.Panels = d.Panels[:1]
	got, err = e.Run(t.Context(), RunRequest{Dashboard: d})
	if err != nil || got[0].Status != "empty" {
		t.Fatalf("empty health: %+v %v", got, err)
	}
}

func TestRollupPanelsAggregateContract(t *testing.T) {
	engine, repo := newTestEngine(t)
	at := fixtureStart
	querytest.CommitSpans(t, repo, at, "shop", "checkout", "", 10, 1, 100)
	querytest.CommitSpans(t, repo, at.Add(10*time.Minute), "shop", "checkout", "", 30, 0, 200)
	querytest.CommitSpans(t, repo, at, "shop", "payment", "", 20, 0, 40)
	reader := observability.New(engine, engine, 30)
	e := NewExecutor(engine, 30)
	e.SetRollupReader(reader)
	e.now = func() time.Time { return at.Add(time.Hour) }
	d := Dashboard{Name: "Health", Time: Time{Range: "1h"}, Panels: []Panel{{ID: "h", Title: "H", Viz: "health", Query: &Spec{From: "spans", Where: []string{"namespace = 'shop'", "'checkout' = service"}}}}}
	got, err := e.Run(t.Context(), RunRequest{Dashboard: d})
	if err != nil {
		t.Fatal(err)
	}
	scope := observability.Scope{Namespace: "shop", Service: "checkout", Start: at, End: at.Add(time.Hour)}
	o, err := reader.Overview(t.Context(), scope, 400)
	if err != nil {
		t.Fatal(err)
	}
	want := &HealthFrame{Health: string(o.Health), Counts: o.Counts, TotalSpans: o.TotalSpans, Requests: o.Requests, RequestErrors: o.RequestErrors, ErrorRate: o.ErrorRate * 100, ServiceCount: o.ServiceCount, ErrorTrend: []float64{10, 0}, ErrorTrendTimes: []int64{at.UnixMilli(), at.Add(10 * time.Minute).UnixMilli()}}
	if got[0].Frame == nil || !reflect.DeepEqual(got[0].Frame.Health, want) {
		t.Fatalf("health aggregate got %+v want %+v", got, want)
	}
	if got[0].Frame.Rows != 1 || got[0].Frame.Values[5][0] != *o.Services[0].P95MS {
		t.Fatalf("service p95: %+v", got[0])
	}
}

func TestRollupPanelsRejectCastSemantics(t *testing.T) {
	e := newFixtureExecutor(t)
	for _, where := range []string{"CAST(service AS BOOLEAN) = CAST('true' AS BOOLEAN)", "service = CAST('checkout' AS BOOLEAN)"} {
		d := Dashboard{Name: "Cast", Panels: []Panel{{ID: "h", Title: "H", Viz: "health", Query: &Spec{From: "spans", Where: []string{where}}}}}
		if err := e.Validate(t.Context(), &d); err == nil {
			t.Fatalf("silently discarded cast in %s", where)
		}
	}
}

func TestRollupPanelsRejectNormalizedEquality(t *testing.T) {
	e := newFixtureExecutor(t)
	scope := Scope{Vars: map[string]Value{"s": {Values: []string{" checkout "}}}}
	for _, where := range []string{"namespace = ' shop '", "service = ' checkout '", "service = $s"} {
		if _, _, err := rollupFilterValue(checkedRollupFilter(t, e, where), scope); err == nil {
			t.Fatalf("scope normalization would change equality: %s", where)
		}
	}
}

func TestRollupPanelsScopesAndSelection(t *testing.T) {
	e := newFixtureExecutor(t)
	for _, viz := range []string{"health", "service_map"} {
		p := Panel{ID: "p", Title: "P", Viz: viz, Query: &Spec{From: "spans"}}
		scope := Scope{Start: fixtureStart, End: fixtureStart.Add(time.Hour), Vars: map[string]Value{"s": {Values: []string{"checkout"}}}}
		field, value, err := rollupFilterValue(checkedRollupFilter(t, e, "$s = service"), scope)
		if err != nil || field != "service" || value != "checkout" {
			t.Fatalf("variable: %s %s %v", field, value, err)
		}
		for _, v := range []Value{{All: true}, {Values: []string{"checkout", "payment"}}, {Values: []string{""}}} {
			scope.Vars["s"] = v
			if _, _, err := rollupFilterValue(checkedRollupFilter(t, e, "service = $s"), scope); err == nil {
				t.Fatalf("accepted %+v", v)
			}
		}
		where, args, err := selectionWhere(&p, nil, scope, map[string]string{"service": "checkout"}, nil)
		if err != nil || !strings.Contains(where, "service") || args[len(args)-1] != "checkout" {
			t.Fatalf("selection %s %+v %v", where, args, err)
		}
		if _, _, err := selectionWhere(&p, nil, scope, map[string]string{"operation": "pay"}, nil); err == nil {
			t.Fatal("accepted non-service selection")
		}
		frame, _, err := e.runRollupPanel(t.Context(), &p, nil, scope)
		if err == nil || frame != nil {
			t.Fatalf("missing reader: %+v %v", frame, err)
		}
	}
}

func TestRollupPanelsValidateScopeOnly(t *testing.T) {
	for _, viz := range []string{"health", "service_map"} {
		for _, q := range []*Spec{{From: "logs"}, {From: "spans", Measures: []string{"count()"}}, {From: "spans", By: []string{"service"}}, {From: "spans", Bucket: "auto"}, {From: "spans", Sort: "spans"}} {
			d := Dashboard{Name: "Scope", Panels: []Panel{{ID: "p", Title: "P", Viz: viz, Query: q}}}
			Normalize(&d)
			if len(Validate(&d)) == 0 {
				t.Fatalf("accepted %s %+v", viz, q)
			}
		}
	}
}
func TestRollupPanelsApplyServiceBeforeLimit(t *testing.T) {
	engine, repo := newTestEngine(t)
	at := fixtureStart
	spans := []telemetry.Span{{Namespace: "shop", ServiceName: "quiet", StartUnixNanos: at.UnixNano(), DurationMS: 2}}
	for i := 1; i <= 500; i++ {
		spans = append(spans, telemetry.Span{Namespace: "shop", ServiceName: fmt.Sprintf("noisy-%d", i), StartUnixNanos: at.UnixNano(), StatusCode: "STATUS_CODE_ERROR", DurationMS: 4000})
	}
	commit(t, repo, spans, nil)
	_, err := engine.DB.Exec(`INSERT INTO edge_rollup(namespace,bucket,caller,callee,calls,avg_ms,error_rate,edge_type) SELECT 'shop',?,'noisy-'||i,'sink',100,100,.5,'call' FROM generate_series(1,500) AS t(i)`, at)
	if err != nil {
		t.Fatal(err)
	}
	_, err = engine.DB.Exec(`INSERT INTO edge_rollup(namespace,bucket,caller,callee,calls,avg_ms,error_rate,edge_type) VALUES ('shop',?,'quiet','sink',1,2,0,'call')`, at)
	if err != nil {
		t.Fatal(err)
	}
	e := NewExecutor(engine, 30)
	e.SetRollupReader(observability.New(engine, engine, 30))
	e.now = func() time.Time { return at.Add(time.Hour) }
	d := Dashboard{Name: "Quiet", Time: Time{Range: "1h"}, Panels: []Panel{{ID: "h", Title: "H", Viz: "health", Query: &Spec{From: "spans", Where: []string{"namespace = 'shop'", "service = 'quiet'"}}}, {ID: "m", Title: "M", Viz: "service_map", Query: &Spec{From: "spans", Where: []string{"namespace = 'shop'", "service = 'quiet'"}}}}}
	got, err := e.Run(t.Context(), RunRequest{Dashboard: d})
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Frame.Rows != 1 || got[0].Frame.Values[0][0] != "quiet" || got[1].Frame.Rows != 2 {
		t.Fatalf("post-limit scope loss: %+v", got)
	}
	for i := range d.Panels {
		d.Panels[i].Query.Where = []string{"namespace = 'shop'"}
		d.Panels[i].Query.Limit = 1000
	}
	got, err = e.Run(t.Context(), RunRequest{Dashboard: d})
	if err != nil || got[0].Frame.Rows != 400 || got[1].Frame.Rows != 800 || !got[0].Frame.Truncated || !got[1].Frame.Truncated {
		t.Fatalf("400 per-read cap: %+v %v", got, err)
	}
}
func TestRollupPanelsRejectUnrepresentableFilters(t *testing.T) {
	e := newFixtureExecutor(t)
	cases := []struct{ where, message string }{
		{"attributes['http.route'] = '/cart'", "rollup panels support equality filters on namespace or service"},
		{"service <> 'checkout'", "rollup panels support equality filters on namespace or service"},
		{"service = operation", "rollup equality needs a literal or variable"},
	}
	for _, tc := range cases {
		d := Dashboard{Name: "Map", Panels: []Panel{{ID: "map", Title: "Map", Viz: "service_map", Query: &Spec{From: "spans", Where: []string{tc.where}}}}}
		err := e.Validate(t.Context(), &d)
		var got Problems
		want := Problem{Path: "panels[0].query.where[0]", Message: tc.message, Hint: "use namespace or service equality with a literal or single-value variable"}
		if !errors.As(err, &got) || !containsProblem(got, want) {
			t.Fatalf("%s: got %v want %+v", tc.where, err, want)
		}
	}
}

type countingHealthReadDB struct {
	observability.DB
	reads int
}

func (db *countingHealthReadDB) QueryContext(ctx context.Context, sql string, args ...any) (queryrows.Rows, error) {
	db.reads++
	return db.DB.QueryContext(ctx, sql, args...)
}
func TestHealthPanelReadsOnlySummaryAndTrendForScopedRollups(t *testing.T) {
	engine, repo := newTestEngine(t)
	at := fixtureStart
	querytest.CommitSpans(t, repo, at, "shop", "checkout", "", 10, 1, 100)
	querytest.CommitSpans(t, repo, at.Add(10*time.Minute), "shop", "checkout", "", 30, 0, 200)
	querytest.CommitSpans(t, repo, at, "other", "checkout", "", 100, 100, 100)
	querytest.CommitSpans(t, repo, at, "shop", "payment", "", 100, 100, 100)
	counter := &countingHealthReadDB{DB: engine}
	executor := NewExecutor(engine, 30)
	executor.SetRollupReader(observability.New(counter, engine, 30))
	executor.now = func() time.Time { return at.Add(time.Hour) }
	out, err := executor.Run(t.Context(), RunRequest{Dashboard: Dashboard{Name: "Health", Time: Time{Range: "1h"}, Panels: []Panel{{ID: "health", Title: "Health", Viz: "health", Query: &Spec{From: "spans", Where: []string{"namespace='shop'", "service='checkout'"}}}}}})
	if err != nil || len(out) != 1 || out[0].Status != "ok" {
		t.Fatalf("health panel: %+v %v", out, err)
	}
	if counter.reads != 2 {
		t.Fatalf("health panel issued %d reads; want summary and trend only", counter.reads)
	}
	if !reflect.DeepEqual(out[0].Frame.Health.ErrorTrend, []float64{10, 0}) || out[0].Frame.Health.ErrorRate != 2.5 {
		t.Fatalf("scoped health percentages: %+v", out[0].Frame.Health)
	}
}

func checkedRollupFilter(t *testing.T, e *Executor, source string) Filter {
	t.Helper()
	sig, _ := lookupSignal("spans")
	f, err := checkFilter(t.Context(), e.engine, sig, map[string]Variable{"s": {Name: "s", Kind: "custom", Options: []string{"checkout"}}}, source)
	if err != nil {
		t.Fatal(err)
	}
	return f
}
