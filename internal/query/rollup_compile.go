package query

import (
	"fmt"
	"time"

	"github.com/labstack/pitot/internal/rollupsql"
)

func rollupDimension(name string) bool {
	switch name {
	case "namespace", "service", "kind", "status":
		return true
	}
	return false
}

// rollupPlan accepts only aggregates whose complete population can be represented
// by minute summaries. Unchecked filters have unknown dependencies and stay raw.
func rollupPlan(p *Panel, measures []Measure, filters []Filter, scope Scope) bool {
	if p.Query == nil || (p.Query.From != "spans" && p.Query.From != "logs") || len(measures) == 0 {
		return false
	}
	switch p.Viz {
	case "stat", "gauge", "timeseries", "bar", "table":
	default:
		return false
	}
	endpoint := endpointPlan(p, filters, scope)
	for _, f := range filters {
		if scope.dropped(f) {
			continue
		}
		if f.Columns == nil {
			return false
		}
		for _, c := range f.Columns {
			if !rollupQueryDimension(p, c) || c == "attributes['http.route']" && !endpoint {
				return false
			}
		}
	}
	for _, by := range p.Query.By {
		if !rollupQueryDimension(p, by) || by == "attributes['http.route']" && !endpoint {
			return false
		}
	}
	for _, m := range measures {
		if p.Query.From == "logs" && m.Func != "count" && m.Func != "rate" && m.Func != "share" {
			return false
		}
		switch m.Func {
		case "count", "rate", "error_rate", "share":
		case "avg", "min", "max", "sum", "p50", "p75", "p90", "p95", "p99", "quantile":
			if m.Field == nil || m.Field.Text != "duration_ms" || m.Field.Key != "" {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func compileRollupQuery(p *Panel, measures []Measure, filters []Filter, scope Scope) (Compiled, error) {
	if scope.Interval > 0 {
		scope.Interval = max(scope.Interval, time.Minute)
	}
	return compileAggregateQuery(p, measures, filters, scope, true)
}

// Durations use fixed scale-3 OpenTelemetry exponential buckets. Merge their
// counts, find the rank's bucket, then interpolate linearly within that bucket.
// Positive bucket k covers (2^((k-1)/8), 2^(k/8)]; INT_MIN represents zero.
// The estimate is approximate, bounded by one positive bucket (9.05%).
func rollupQuantileSQL(q float64) string {
	return fmt.Sprintf(`(SELECT %[2]s FROM (SELECT k,n,sum(n) OVER (ORDER BY k) cum,sum(n) OVER () total
 FROM (SELECT e.key k,sum(e.value)::DOUBLE n
 FROM unnest(flatten(list_transform(list(hist), lambda h: map_entries(h)))) entries(e)
 GROUP BY e.key HAVING sum(e.value)>0)) cumulative WHERE cum >= %[1]s*total ORDER BY k LIMIT 1)`, sqlFloat(q), rollupsql.Interpolate(sqlFloat(q), "k", "n", "cum", "total"))
}

func rollupMeasureSQL(m Measure, seconds, partition string) string {
	switch m.Func {
	case "count":
		return "coalesce(sum(spans),0)::DOUBLE"
	case "rate":
		return "coalesce(sum(spans),0) / nullif(" + seconds + ",0)"
	case "error_rate":
		return "100.0 * " + rollupsql.RequestErrorRate
	case "share":
		return "100.0 * sum(spans) / sum(sum(spans)) OVER (" + partition + ")"
	case "avg":
		return "sum(duration_sum) / nullif(sum(spans),0)"
	case "sum":
		return "sum(duration_sum)::DOUBLE"
	case "min":
		return "min(duration_min)::DOUBLE"
	case "max":
		return "max(duration_max)::DOUBLE"
	default:
		return rollupQuantileSQL(m.Q)
	}
}

func rollupRankingSQL(extra string, m Measure, seconds float64) (string, string, string) {
	value := rollupMeasureSQL(m, sqlFloat(seconds), "")
	samples := "sum(spans)"
	if m.Func == "error_rate" {
		samples = rollupsql.ServedSpans
		extra = requestErrorRankingSQL(rollupsql.ServedErrorSpans)
	}
	return value, samples, extra
}

// coveredSecondsSQL returns the covered-seconds expression and the window
// bound values it reads, in the left-to-right order of the ? placeholders it
// emits. The start, FreshTo-clamped end and whole-window duration ride as bind
// parameters rather than rendered literals so the compiled statement text is
// identical across time windows of the same panel, which lets the snapshot
// compile cache hit instead of reparsing a per-request string. The bucket
// width stays a literal: it is constant for a fixed relative range, so it does
// not vary the text. Every returned value corresponds to exactly one emitted
// placeholder, so callers append them positionally and the arg count matches.
func coveredSecondsSQL(scope Scope, bucket string, totals bool) (string, []any) {
	// Coverage begins at the first minute bucket whose start is in the window.
	start := scope.Start.Truncate(time.Minute)
	if start.Before(scope.Start) {
		start = start.Add(time.Minute)
	}
	end := scope.End
	if !scope.FreshTo.IsZero() && scope.FreshTo.Before(end) {
		end = scope.FreshTo
	}
	startNS, endNS := start.UnixNano(), end.UnixNano()
	full := max(0, end.Sub(start).Seconds())
	if bucket == "" {
		return "?::DOUBLE", []any{full}
	}
	covered := fmt.Sprintf("greatest(0.0, (least(?::BIGINT, epoch_ns(%s)+%d::BIGINT)-greatest(?::BIGINT,epoch_ns(%s)))/1000000000.0)", bucket, scope.Interval.Nanoseconds(), bucket)
	if totals {
		return "CASE WHEN grouping(" + bucket + ")=1 THEN ?::DOUBLE ELSE " + covered + " END", []any{full, endNS, startNS}
	}
	return covered, []any{endNS, startNS}
}

// Endpoint routing deliberately accepts only the nonempty-route population,
// never a value predicate: overflow combines routes and cannot answer lookups.
func endpointPlan(p *Panel, filters []Filter, scope Scope) bool {
	if p.Query == nil || p.Query.From != "spans" {
		return false
	}
	route := false
	for _, by := range p.Query.By {
		if by == "attributes['http.route']" {
			route = true
		}
	}
	if !route {
		return false
	}
	population := false
	for _, f := range filters {
		if scope.dropped(f) {
			continue
		}
		population = population || f.RoutePopulation
		for _, c := range f.Columns {
			if c == "attributes['http.route']" && !f.RoutePopulation {
				return false
			}
		}
	}
	return population
}

func rollupQueryDimension(p *Panel, name string) bool {
	if p.Query.From == "logs" {
		return name == "namespace" || name == "service" || name == "severity"
	}
	return rollupDimension(name) || name == "attributes['http.route']"
}

func rollupSource(p *Panel) string {
	if p.Query.From == "logs" {
		return "log_rollup"
	}
	for _, by := range p.Query.By {
		if by == "attributes['http.route']" {
			return "endpoint_rollup"
		}
	}
	return "span_rollup"
}

func rollupReadSource(source string) string {
	switch source {
	case "log_rollup":
		return "(SELECT *, logs AS spans FROM log_rollup)"
	case "endpoint_rollup":
		return `(SELECT *, struct_pack("http.route" := route)::VARIANT AS attributes FROM endpoint_rollup)`
	default:
		return "span_rollup"
	}
}
