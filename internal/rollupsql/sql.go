// Package rollupsql builds DuckDB expressions over the analytical span cache.
// Its arguments are SQL fragments owned by the caller.
package rollupsql

import "fmt"

const (
	outboundKinds       = "('SPAN_KIND_CLIENT', 'SPAN_KIND_PRODUCER')"
	outbound            = "kind IN " + outboundKinds
	Served              = "(kind IS NULL OR kind NOT IN " + outboundKinds + ")"
	servedError         = Served + " AND status='STATUS_CODE_ERROR'"
	ServedSpans         = "coalesce(sum(spans) FILTER (WHERE " + Served + "),0)"
	ServedErrorSpans    = "coalesce(sum(spans) FILTER (WHERE " + servedError + "),0)"
	RequestErrorRate    = "(" + ServedErrorSpans + "::DOUBLE / nullif(" + ServedSpans + ",0))"
	outboundSpans       = "sum(spans) FILTER (WHERE " + outbound + ")"
	outboundErrorSpans  = "coalesce(sum(spans) FILTER (WHERE " + outbound + " AND status='STATUS_CODE_ERROR'),0)"
	CallErrorRate       = "(" + outboundErrorSpans + "::DOUBLE / nullif(" + outboundSpans + ",0))"
	RawServedSpans      = "count(*) FILTER (WHERE " + Served + ")"
	RawServedErrorSpans = "count(*) FILTER (WHERE " + servedError + ")"
	RawRequestErrorRate = "(" + RawServedErrorSpans + "::DOUBLE / nullif(" + RawServedSpans + ",0))"
)

// Bin maps a duration in milliseconds to a scale-3 exponential histogram key.
func Bin(duration string) string {
	return fmt.Sprintf("CASE WHEN %[1]s>0 AND NOT isnan(%[1]s) THEN coalesce(try_cast(ceil(log2(%[1]s)*8) AS INTEGER),2147483647) ELSE -2147483648 END", duration)
}

// Interpolate locates the rank linearly within (2^((k-1)/8), 2^(k/8)].
// Zero has its own sentinel. At k >= 8192 the upper edge exceeds DOUBLE's
// finite range, so saturate before computing the width of that bin.
func Interpolate(q, k, n, cum, total string) string {
	lower := "pow(2.0,(" + k + "-1)/8.0)"
	upper := "pow(2.0," + k + "/8.0)"
	fraction := fmt.Sprintf("greatest(0.0,least(1.0,(%s*%s-(%s-%s))/%s))", q, total, cum, n, n)
	return fmt.Sprintf("CASE WHEN %s=-2147483648 THEN 0.0 WHEN %s>=8192 THEN 1.7976931348623157e308::DOUBLE ELSE %s+(%s-%s)*%s END", k, k, lower, upper, lower, fraction)
}

// Quantile reduces cumulative, nonempty bins to one quantile per group.
func Quantile(q, k, n, cum, total string) string {
	return "min(" + Interpolate(q, k, n, cum, total) + ") FILTER (WHERE " + cum + " >= " + q + "*" + total + ")"
}

// NamespaceServiceWindow keeps each namespace's counts and latency population independent.
// Latency falls back to outbound calls when they are the service's whole window.
func NamespaceServiceWindow(where, bucket string) string {
	const dimensions = "namespace,service"
	group, projection := dimensions, ""
	if bucket != "" {
		group += ",period"
		projection = "," + bucket + " AS period"
	}
	return `WITH scoped AS (
    SELECT ` + dimensions + projection + `, kind, status, spans, hist
    FROM span_rollup WHERE service <> '' AND (` + where + `)
), counts AS (
    SELECT ` + group + `, sum(spans)::BIGINT AS spans, ` + ServedErrorSpans + `::BIGINT AS error_spans,
           ` + RequestErrorRate + ` AS error_rate,
           ` + CallErrorRate + ` AS call_error_rate,
           ` + ServedSpans + `::BIGINT AS served_spans
    FROM scoped GROUP BY ` + group + `
), entries AS (
    SELECT ` + group + `, unnest(map_entries(hist)) AS entry
    FROM scoped JOIN counts USING (` + group + `)
    WHERE counts.served_spans = 0 OR ` + Served + `
), bins AS (
    SELECT ` + group + `, entry.key AS k, sum(entry.value)::DOUBLE AS n
    FROM entries GROUP BY ` + group + `, k
), cdf AS (
    SELECT *, sum(n) OVER (PARTITION BY ` + group + ` ORDER BY k) AS cum,
              sum(n) OVER (PARTITION BY ` + group + `) AS total
    FROM bins WHERE n>0
), latency AS (
    SELECT ` + group + `, ` + Quantile("0.5", "k", "n", "cum", "total") + ` AS p50,
           ` + Quantile("0.95", "k", "n", "cum", "total") + ` AS p95
    FROM cdf GROUP BY ` + group + `
)
SELECT ` + group + `, spans, served_spans, error_spans, error_rate,
       coalesce(p50,0) AS p50, coalesce(p95,0) AS p95, call_error_rate
FROM counts LEFT JOIN latency USING (` + group + `)`
}
