package query

import (
	"errors"
	"github.com/labstack/pitot/internal/telemetry"
	"math"
	"strings"
	"testing"
	"time"
)

func TestExemplarsResolveQueryVariablesWithOneSlot(t *testing.T) {
	duck, repo := newTestEngineWithPool(t, 1)
	commit(t, repo, shopSpans(), nil)
	e := NewExecutor(duck, 30)
	t.Cleanup(e.Close)
	e.now = func() time.Time { return fixtureStart.Add(time.Hour) }
	e.batchTimeout = 100 * time.Millisecond
	d := shopDashboard()
	d.Variables[0].Default = ""
	req := ExemplarRequest{Dashboard: d, PanelID: "by_route", From: fixtureStart, To: e.now()}
	options := map[string]string{"path": "variables", "status": "admitted"}
	before := readAdmissionMetric(t, "requests_total", options)
	got, err := e.Exemplars(t.Context(), req)
	if got := readAdmissionMetric(t, "requests_total", options) - before; got != 0 {
		t.Errorf("nested variable admissions = %v, want 0", got)
	}
	if err != nil || len(got.Traces) == 0 {
		t.Fatalf("exemplars with a resolved service: %v, %d traces", err, len(got.Traces))
	}
}

func TestExemplarsCheckedScope(t *testing.T) {
	e := newFixtureExecutor(t)
	req := ExemplarRequest{Dashboard: shopDashboard(), PanelID: "by_route", From: fixtureStart.Add(30 * time.Minute), To: fixtureStart.Add(31 * time.Minute), Dimensions: map[string]string{"attributes['http.route']": "/cart"}}
	got, err := e.Exemplars(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Traces) != 1 || got.Traces[0].Service != "checkout" || got.Traces[0].DurationMS != 900 || got.Traces[0].Status != "STATUS_CODE_ERROR" {
		t.Fatalf("traces: %+v", got)
	}
	req.Vars = map[string]Value{"service": {Values: []string{"frontend"}}}
	got, err = e.Exemplars(t.Context(), req)
	if err != nil || len(got.Traces) != 0 {
		t.Fatalf("filter escaped: %+v %v", got, err)
	}
	req.From = fixtureStart.Add(-time.Hour)
	req.To = fixtureStart.Add(2 * time.Hour)
	req.Dimensions = nil
	req.Vars = nil
	got, err = e.Exemplars(t.Context(), req)
	if err != nil || len(got.Traces) != 20 || !got.Truncated {
		t.Fatalf("cap: %+v %v", got, err)
	}
}
func TestExemplarsRejectForgedDimensions(t *testing.T) {
	e := newFixtureExecutor(t)
	req := ExemplarRequest{Dashboard: shopDashboard(), PanelID: "by_route", From: fixtureStart, To: fixtureStart.Add(time.Hour), Dimensions: map[string]string{"service": "frontend"}}
	_, err := e.Exemplars(t.Context(), req)
	var problems Problems
	want := Problem{Path: "dimensions", Message: "dimensions must name query.by fields and values at most 500 characters", Hint: "select one of the panel grouping fields"}
	if !errors.As(err, &problems) || !containsProblem(problems, want) {
		t.Fatalf("got %v want %+v", err, want)
	}
	req.Dimensions = map[string]string{"attributes['http.route']": "x'); DROP TABLE spans; --"}
	got, err := e.Exemplars(t.Context(), req)
	if err != nil || len(got.Traces) != 0 {
		t.Fatalf("hostile value: %+v %v", got, err)
	}
	req.Dashboard.Panels[2].Query.Where = []string{"service IN (SELECT service FROM spans)"}
	if _, err := e.Exemplars(t.Context(), req); err == nil {
		t.Fatal("guard bypass")
	}
}
func TestExemplarsAcceptNamespaceServiceSelection(t *testing.T) {
	for _, viz := range []string{"health", "service_map"} {
		t.Run(viz, func(t *testing.T) {
			panel := &Panel{Viz: viz, Query: &Spec{From: "spans"}}
			dimensions := map[string]string{"namespace": "orbit", "service": "server"}
			scope := Scope{Start: fixtureStart, End: fixtureStart.Add(time.Hour)}
			_, args, err := selectionWhere(panel, nil, scope, dimensions, nil)
			if err != nil {
				t.Fatal(err)
			}
			if len(args) < 2 || args[len(args)-2] != "orbit" || args[len(args)-1] != "server" {
				t.Fatalf("selection arguments = %v; want namespace and service", args)
			}
		})
	}
}

func TestExemplarNamespaceSelectionMatchesBrowserLengthLimit(t *testing.T) {
	panel := &Panel{Viz: "service_map", Query: &Spec{From: "spans"}}
	scope := Scope{Start: fixtureStart, End: fixtureStart.Add(time.Hour)}
	namespace := strings.Repeat("界", 498) + "🌕"
	dimensions := map[string]string{"namespace": namespace, "service": "server"}
	_, args, err := selectionWhere(panel, nil, scope, dimensions, nil)
	if err != nil {
		t.Fatal(err)
	}
	if args[len(args)-2] != namespace {
		t.Fatal("namespace filter changed before matching")
	}
	dimensions["namespace"] += "x"
	if _, _, err := selectionWhere(panel, nil, scope, dimensions, nil); err == nil {
		t.Fatal("overlong namespace accepted")
	}
}

func TestExemplarBucketValidation(t *testing.T) {
	p := &Panel{Query: &Spec{From: "spans", Histogram: &Histogram{Field: "duration_ms", Buckets: "log2"}}}
	scope := Scope{Start: fixtureStart, End: fixtureStart.Add(time.Hour)}
	bad := math.NaN()
	upper := 1.0
	cases := []struct {
		bucket *SelectionBucket
		want   Problem
	}{
		{&SelectionBucket{Lower: bad}, Problem{Path: "bucket", Message: "bucket needs a spans duration_ms histogram and a finite nonnegative lower bound", Hint: "select a finite duration bucket"}},
		{&SelectionBucket{Lower: 2, Upper: &upper}, Problem{Path: "bucket.upper", Message: "upper must be finite and greater than lower", Hint: "select a larger upper bound or omit it for overflow"}},
	}
	for _, tc := range cases {
		_, _, err := selectionWhere(p, nil, scope, nil, tc.bucket)
		var got Problems
		if !errors.As(err, &got) || !containsProblem(got, tc.want) {
			t.Fatalf("got %v want %+v", err, tc.want)
		}
	}
}
func TestExemplarsLogsCandidateUsesRedactedBody(t *testing.T) {
	engine, repo := newTestEngine(t)
	n := fixtureStart.UnixNano()
	spans := []telemetry.Span{{Namespace: "shop", ServiceName: "checkout", TraceID: "log-trace", SpanID: "root", Name: "root", DurationMS: 1, StartUnixNanos: n, EndUnixNanos: n + 1000000, IngestedAt: n}}
	logs := []telemetry.Log{{Namespace: "shop", ServiceName: "checkout", TraceID: "log-trace", Body: "token=secret failed", BodyTemplate: "token=secret failed", EventUnixNanos: n, IngestedAt: n}}
	commit(t, repo, spans, logs)
	e := NewExecutor(engine, 30)
	e.now = func() time.Time { return fixtureStart.Add(time.Hour) }
	d := Dashboard{Name: "Log lineage", Time: Time{Range: "1h"}, Panels: []Panel{{ID: "p", Title: "P", Viz: "bar", Query: &Spec{From: "logs", Where: []string{"body LIKE '%failed%'"}, Measures: []string{"count()"}, By: []string{"severity"}}}}}
	req := ExemplarRequest{Dashboard: d, PanelID: "p", From: fixtureStart, To: fixtureStart.Add(time.Minute)}
	got, err := e.Exemplars(t.Context(), req)
	if err != nil || len(got.Traces) != 1 || got.Traces[0].TraceID != "log-trace" {
		t.Fatalf("logs candidate: %+v %v", got, err)
	}
	req.Dashboard.Panels[0].Query.Where = []string{"body LIKE '%secret%'"}
	got, err = e.Exemplars(t.Context(), req)
	if err != nil || len(got.Traces) != 0 {
		t.Fatalf("searched unredacted source: %+v %v", got, err)
	}
}
