package observability

import (
	"context"
	"fmt"

	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/rollupsql"
)

const overviewScope = `bucket >= $1::TIMESTAMP_NS AND bucket < $2::TIMESTAMP_NS
 AND ($3='' OR namespace=$3) AND ($4='' OR service=$4)`

var overviewQuery = `WITH latency AS (` + rollupsql.NamespaceServiceWindow(overviewScope, "") + `),
 log_counts AS (SELECT namespace,service,sum(logs)::BIGINT AS logs FROM log_rollup
 WHERE service<>'' AND ` + overviewScope + ` GROUP BY namespace,service),
 metric_resources AS (SELECT namespace,service,count(DISTINCT resource) AS resources FROM resource_rollup
 WHERE signal='metrics' AND service<>'' AND ` + overviewScope + ` GROUP BY namespace,service)
 SELECT namespace,service,coalesce(spans,0) AS spans,coalesce(served_spans,0),
 error_rate,coalesce(p50,0),CASE WHEN served_spans>0 THEN p95 END AS p95_ms,
 coalesce(logs,0),coalesce(resources,0),coalesce(error_spans,0)
 FROM latency FULL JOIN log_counts USING(namespace,service) FULL JOIN metric_resources USING(namespace,service)
 ORDER BY error_rate DESC NULLS LAST,p95_ms DESC NULLS LAST,spans DESC,namespace,service LIMIT $5`

func (s *Service) Overview(ctx context.Context, scope Scope, limit int) (Overview, error) {
	scope, err := s.normalizeScope(scope)
	if err != nil {
		return Overview{}, err
	}
	limit, err = normalizeLimit(limit)
	if err != nil {
		return Overview{}, err
	}

	ctx = queryrows.WithWindow(ctx, queryrows.Window{Start: scope.Start, End: scope.End, Namespace: scope.Namespace})
	services, errors, err := s.serviceHealth(ctx, scope, limit)
	if err != nil {
		return Overview{}, err
	}

	data := Overview{Services: services, ServiceCount: len(services), RequestErrors: errors}
	for _, service := range services {
		data.TotalSpans += service.Spans
		data.Requests += service.Requests
		switch service.Health {
		case HealthUnhealthy:
			data.Counts.Unhealthy++
		case HealthDegraded:
			data.Counts.Degraded++
		case HealthHealthy:
			data.Counts.Healthy++
		case HealthUnknown:
			data.Counts.Unknown++
		}
	}
	if data.Requests > 0 {
		data.ErrorRate = float64(errors) / float64(data.Requests)
	}
	data.Health = overallHealth(data.Counts)

	return data, nil
}

func (s *Service) serviceHealth(ctx context.Context, scope Scope, limit int) ([]ServiceHealth, int64, error) {
	rows, err := s.db.QueryContext(ctx, overviewQuery, scope.Start, scope.End, scope.Namespace, scope.Service, limit)
	if err != nil {
		return nil, 0, fmt.Errorf("query service health: %w", err)
	}
	defer rows.Close()

	var totalErrors int64
	services := make([]ServiceHealth, 0)
	for rows.Next() {
		var service ServiceHealth
		if err := rows.Scan(
			&service.Namespace,
			&service.Service,
			&service.Spans,
			&service.Requests,
			&service.ErrorRate,
			&service.P50MS,
			&service.P95MS,
			&service.LogCount,
			&service.MetricCount,
			&service.RequestErrors,
		); err != nil {
			return nil, 0, fmt.Errorf("scan service health: %w", err)
		}
		totalErrors += service.RequestErrors
		service.Health = classify(service.ErrorRate, service.P95MS)
		services = append(services, service)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, fmt.Errorf("iterate service health: %w", err)
	}
	return services, totalErrors, nil
}
