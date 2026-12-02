package observability

import (
	"context"
	"fmt"

	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/rollupsql"
)

const overviewScope = `bucket >= $1::TIMESTAMP_NS AND bucket < $2::TIMESTAMP_NS
 AND ($3='' OR namespace=$3) AND ($4='' OR service=$4)`

var overviewQuery = `WITH latency AS (` + rollupsql.ServiceWindow(overviewScope, "") + `),
 log_counts AS (SELECT service,sum(logs)::BIGINT AS logs FROM log_rollup
 WHERE service<>'' AND ` + overviewScope + ` GROUP BY service),
 metric_resources AS (SELECT service,count(DISTINCT resource) AS resources FROM resource_rollup
 WHERE signal='metrics' AND service<>'' AND ` + overviewScope + ` GROUP BY service)
 SELECT service,coalesce(spans,0) AS spans,coalesce(error_rate,0) AS error_rate,
 coalesce(p50,0),coalesce(p95,0) AS p95_ms,coalesce(logs,0),coalesce(resources,0),coalesce(error_spans,0)
 FROM latency FULL JOIN log_counts USING(service) FULL JOIN metric_resources USING(service)
 ORDER BY error_rate DESC,p95_ms DESC,spans DESC,service LIMIT $5`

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

	data := Overview{Services: services, ServiceCount: len(services)}
	for _, service := range services {
		data.TotalSpans += service.Spans
		switch service.Health {
		case HealthUnhealthy:
			data.Counts.Unhealthy++
		case HealthDegraded:
			data.Counts.Degraded++
		default:
			data.Counts.Healthy++
		}
	}
	if data.TotalSpans > 0 {
		data.ErrorRate = float64(errors) / float64(data.TotalSpans)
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
		var errorSpans int64
		if err := rows.Scan(
			&service.Service,
			&service.Spans,
			&service.ErrorRate,
			&service.P50MS,
			&service.P95MS,
			&service.LogCount,
			&service.MetricCount,
			&errorSpans,
		); err != nil {
			return nil, 0, fmt.Errorf("scan service health: %w", err)
		}
		totalErrors += errorSpans
		service.Health = classify(service.ErrorRate, service.P95MS)
		services = append(services, service)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, fmt.Errorf("iterate service health: %w", err)
	}
	return services, totalErrors, nil
}
