package dashboard

import (
	"fmt"
	"github.com/labstack/pitot/internal/query"
	"github.com/labstack/pitot/internal/rollupsql"
)

// DefaultSpec is every owner's first dashboard: the shape of the whole system,
// filterable to one service.
func DefaultSpec() query.Dashboard {
	service := "service = $service"
	where := []string{rollupsql.Served, service}
	deploys := true
	return query.Dashboard{
		Version:     query.SpecVersion,
		Name:        "System overview",
		Description: "Traffic, errors and latency, reachability, host and container capacity, and service versions.",
		Time:        query.Time{Range: "1h", Refresh: "30s"},
		Annotations: &query.Annotations{Deploys: &deploys},
		Variables:   []query.Variable{{Name: "service", Kind: "query", From: "spans", Field: "service", IncludeAll: true, Default: query.AllValue}},
		Panels: []query.Panel{
			{ID: "requests", Title: "Requests per second", Viz: "stat", Better: "higher", Query: &query.Spec{From: "spans", Where: where, Measures: []string{"rate()"}}},
			{ID: "errors", Better: "lower", Title: "Request errors", Viz: "stat", Query: &query.Spec{From: "spans", Where: where, Measures: []string{"error_rate()"}}, Thresholds: []query.Threshold{{Value: 1, Status: "warn"}, {Value: 5, Status: "bad"}}},
			{ID: "latency_p95", Better: "lower", Title: "p95 latency", Viz: "stat", Query: &query.Spec{From: "spans", Where: where, Measures: []string{"p95(duration_ms)"}}, Thresholds: []query.Threshold{{Value: 750, Status: "warn"}, {Value: 2000, Status: "bad"}}},
			{ID: "error_logs", Better: "lower", Title: "Error logs", Viz: "stat", Query: &query.Spec{From: "logs", Where: []string{"upper(severity) IN ('ERROR', 'FATAL')", service}, Measures: []string{"count()"}}, Thresholds: []query.Threshold{{Value: 1, Status: "warn"}}},
			{ID: "traffic", Title: "Requests by namespace", Viz: "timeseries", Options: &query.Options{Style: "stacked"}, Query: &query.Spec{From: "spans", Where: where, Measures: []string{"rate()"}, By: []string{"namespace"}, Bucket: "auto"}},
			{ID: "latency", Better: "lower", Title: "p95 latency by namespace", Viz: "timeseries", Query: &query.Spec{From: "spans", Where: where, Measures: []string{"p95(duration_ms)"}, By: []string{"namespace"}, Bucket: "auto"}, Thresholds: []query.Threshold{{Value: 2000, Status: "bad"}}},
			{ID: "error_services", Title: "Request errors by service", Viz: "bar", Width: 4, Click: &query.Click{SetVariable: "service"}, Query: &query.Spec{From: "spans", Measures: []string{"error_rate()"}, By: []string{"service", "namespace"}, Limit: 10}},
			{ID: "endpoints", Title: "Slowest endpoints", Description: "Minute summaries retain 128 routes per service; excess routes are combined as Other routes (overflow). Named routes may cover only some minutes. Latency is approximate.", Viz: "table", Width: 8, Query: &query.Spec{From: "spans", Where: []string{rollupsql.Served, service, "attributes['http.route'] <> ''"}, Measures: []string{"p95(duration_ms)", "error_rate()", "rate()"}, By: []string{"namespace", "service", "attributes['http.route']"}, Sort: "p95", Limit: 15}},
			{ID: "check_states", Title: "Reachability", Description: receiverDescription("httpcheck", "Silence after two intervals is bad. Checks on service hosts alone cannot verify outside reachability."), Viz: "state_timeline", Width: 12, SQL: reachabilitySQL, Better: "lower", Thresholds: []query.Threshold{{Value: 1, Status: "bad"}}},
			{ID: "check_latency", Title: "Check latency", Description: receiverDescription("httpcheck", "Latest minute check duration by endpoint and reporting host.name."), Viz: "timeseries", Width: 12, SQL: checkLatencySQL, Unit: "ms"},
			{ID: "service_health", Title: "Service health", Description: receiverDescription("otlp", "Service health and request errors."), Viz: "health", Width: 12, Drill: "traces", Query: &query.Spec{From: "spans", Where: []string{service}}},
			{ID: "service_map", Title: "Services and external dependencies", Description: receiverDescription("otlp", "Failing or slow services and external dependencies observed in client spans."), Viz: "service_map", Width: 12, Height: "m", Query: &query.Spec{From: "spans", Where: []string{service}}},
			capacityPanel("hosts", "Hosts", "hostmetrics", "CPU, memory and fullest filesystem. Silence after two intervals is bad.", hostCapacitySQL()),
			capacityPanel("containers", "Containers", "docker_stats", "CPU: 100% is one core. Silence after two intervals is bad.", containerCapacitySQL()),
			{ID: "versions", Title: "Service versions", Description: receiverDescription("otlp", "Service versions, first seen in selected minute buckets, runtime and SDK."), Viz: "table", Width: 12, SQL: `WITH observations AS (` + versionObservationsSQL + `) SELECT namespace,service,version,min(seen) AS first_seen,runtime_name,runtime_version,sdk_language,sdk_version FROM observations WHERE version IS NOT NULL AND version<>'' GROUP BY namespace,service,version,runtime_name,runtime_version,sdk_language,sdk_version ORDER BY first_seen DESC,namespace,service,version`},
		},
	}
}

func receiverDescription(receiver, description string) string {
	return description + " Supplied by the Collector `" + receiver + "` receiver. [Collector setup](https://pitot.dev/docs/get-started/send-telemetry#watch-hosts-containers-and-endpoints)."
}

func capacityPanel(id, title, receiver, description, sql string) query.Panel {
	columns := []query.ColumnFormat{{Field: "status", Format: "status"}, {Field: "pressure", Format: "unit", Unit: "percent"}, {Field: "cpu_percent", Format: "unit", Unit: "percent"}, {Field: "memory_percent", Format: "unit", Unit: "percent"}}
	if id == "hosts" {
		columns = append(columns, query.ColumnFormat{Field: "filesystem_percent", Format: "unit", Unit: "percent"})
	}
	return query.Panel{ID: id, Title: title, Description: receiverDescription(receiver, description+fmt.Sprintf(" Pressure is degraded at %d%% and unhealthy at %d%%.", capacityDegraded, capacityUnhealthy)), Viz: "table", Width: 12, SQL: sql, Better: "lower", Thresholds: []query.Threshold{{Value: capacityDegraded, Status: "warn"}, {Value: capacityUnhealthy, Status: "bad"}}, Options: &query.Options{Columns: columns}}
}
