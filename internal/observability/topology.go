package observability

import (
	"cmp"
	"context"
	"fmt"
	"sort"

	"github.com/labstack/pitot/internal/queryrows"
)

const topologyEdgesQuery = `
SELECT
  namespace,
  caller,
  callee,
  edge_type,
  CAST(SUM(calls) AS BIGINT) AS calls,
  COALESCE(SUM(avg_ms * calls) / NULLIF(SUM(calls), 0), 0) AS average_ms,
  COALESCE(SUM(error_rate * calls) / NULLIF(SUM(calls), 0), 0) AS error_rate
FROM edge_rollup
WHERE edge_type<>'peer' AND bucket >= ? AND bucket < ? AND (? = '' OR namespace = ?) AND (? = '' OR caller = ? OR callee = ?)
GROUP BY namespace, caller, callee, edge_type
ORDER BY calls DESC, namespace ASC, caller ASC, callee ASC
LIMIT ?`

// Peer calls describe the edge. Only telemetry emitted by the destination
// can supply its request metrics.
const topologyPeersQuery = `
 SELECT namespace,caller,callee,sum(calls)::BIGINT AS calls,
 sum(avg_ms*calls)/sum(calls) AS average_ms,sum(error_rate*calls)/sum(calls) AS error_rate
 FROM edge_rollup WHERE edge_type='peer' AND bucket>=? AND bucket<?
 AND (?='' OR namespace=?) AND (?='' OR caller=? OR callee=?)
 AND NOT EXISTS (SELECT 1 FROM service_rollup s WHERE s.namespace=edge_rollup.namespace AND s.service=edge_rollup.callee AND s.bucket>=? AND s.bucket<?)
 GROUP BY namespace,caller,callee ORDER BY error_rate DESC,calls DESC,namespace,caller,callee LIMIT ?`

func (s *Service) Topology(ctx context.Context, scope Scope, limit int) (Topology, error) {
	scope, err := s.normalizeScope(scope)
	if err != nil {
		return Topology{}, err
	}
	limit, err = normalizeLimit(limit)
	if err != nil {
		return Topology{}, err
	}

	ctx = queryrows.WithWindow(ctx, queryrows.Window{Start: scope.Start, End: scope.End, Namespace: scope.Namespace})
	nodes, _, err := s.serviceHealth(ctx, scope, limit)
	if err != nil {
		return Topology{}, err
	}
	rows, err := s.db.QueryContext(ctx, topologyEdgesQuery, scope.Start, scope.End, scope.Namespace, scope.Namespace, scope.Service, scope.Service, scope.Service, limit)
	if err != nil {
		return Topology{}, fmt.Errorf("query topology edges: %w", err)
	}
	defer rows.Close()

	edges := make([]Edge, 0)
	for rows.Next() {
		var edge Edge
		if err := rows.Scan(&edge.Namespace, &edge.Caller, &edge.Callee, &edge.Type, &edge.Calls, &edge.AverageMS, &edge.ErrorRate); err != nil {
			return Topology{}, fmt.Errorf("scan topology edge: %w", err)
		}
		edges = append(edges, edge)
	}
	if err := rows.Err(); err != nil {
		return Topology{}, fmt.Errorf("iterate topology edges: %w", err)
	}

	// Close the first stream before acquiring another read-pool slot.
	rows.Close()
	external, err := s.db.QueryContext(ctx, topologyPeersQuery, scope.Start, scope.End, scope.Namespace, scope.Namespace, scope.Service, scope.Service, scope.Service, scope.Start, scope.End, limit)
	if err != nil {
		return Topology{}, fmt.Errorf("query external peers: %w", err)
	}
	defer external.Close()
	known := map[[2]string]bool{}
	for _, n := range nodes {
		known[[2]string{n.Namespace, n.Service}] = true
	}
	for external.Next() {
		edge := Edge{Type: "call"}
		if err := external.Scan(&edge.Namespace, &edge.Caller, &edge.Callee, &edge.Calls, &edge.AverageMS, &edge.ErrorRate); err != nil {
			return Topology{}, fmt.Errorf("scan external peer: %w", err)
		}
		key := [2]string{edge.Namespace, edge.Callee}
		if !known[key] {
			nodes = append(nodes, ServiceHealth{Namespace: edge.Namespace, Service: edge.Callee, Health: HealthUnknown})
			known[key] = true
		}
		edges = append(edges, edge)
	}
	if err := external.Err(); err != nil {
		return Topology{}, err
	}
	sort.SliceStable(nodes, func(i, j int) bool {
		a, b := nodes[i], nodes[j]
		return cmp.Or(
			cmp.Compare(healthMetric(b.ErrorRate), healthMetric(a.ErrorRate)),
			cmp.Compare(healthMetric(b.P95MS), healthMetric(a.P95MS)),
			cmp.Compare(b.Spans, a.Spans),
			cmp.Compare(a.Namespace, b.Namespace),
			cmp.Compare(a.Service, b.Service),
		) < 0
	})
	sort.SliceStable(edges, func(i, j int) bool {
		a, b := edges[i], edges[j]
		if a.ErrorRate != b.ErrorRate {
			return a.ErrorRate > b.ErrorRate
		}
		if a.Calls != b.Calls {
			return a.Calls > b.Calls
		}
		if a.Namespace != b.Namespace {
			return a.Namespace < b.Namespace
		}
		if a.Caller != b.Caller {
			return a.Caller < b.Caller
		}
		return a.Callee < b.Callee
	})
	nodes = nodes[:min(len(nodes), limit)]
	edges = edges[:min(len(edges), limit)]

	return Topology{Nodes: nodes, Edges: edges}, nil
}

func healthMetric(value *float64) float64 {
	if value == nil {
		return -1
	}
	return *value
}
