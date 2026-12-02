package engine

import (
	"context"
	"fmt"
	"time"

	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/rollupsql"
)

// Read the canonical dedicated route column, including semconv conversion and
// spill semantics. Its Parquet predicate also skips files without routes.
// Rank route populations before building histograms, then fold the rest before
// aggregation. The overflow row keeps every eligible span, including its errors
// and duration distribution; retained routes can vary between minutes. Queries
// selecting individual routes therefore stay raw.
func endpointRollupInsertSQL(keys string) string {
	return fmt.Sprintf(`INSERT INTO endpoint_rollup
 WITH eligible AS MATERIALIZED (
 SELECT s.namespace,%s bucket,s.service,
 coalesce(s.kind,'') kind,coalesce(s.status,'') status,
 s._a_http_route route,s.duration_ms
 FROM spans s WHERE %s
 AND s.start_time >= ?::TIMESTAMP_NS::TIMESTAMPTZ_NS AND s.start_time < ?::TIMESTAMP_NS::TIMESTAMPTZ_NS
 AND s._a_http_route <> ''),
 routes AS (SELECT namespace,bucket,service,route,
 row_number() OVER (PARTITION BY namespace,bucket,service ORDER BY count(*) DESC,route) r
 FROM eligible GROUP BY namespace,bucket,service,route),
 folded AS (SELECT e.* EXCLUDE(route),CASE WHEN r.r<=%d THEN e.route ELSE 'Other routes (overflow)' END route,r.r>%d overflow
 FROM eligible e JOIN routes r USING(namespace,bucket,service,route))
 SELECT namespace,bucket,service,kind,status,route,overflow,count(*),sum(duration_ms),min(duration_ms),max(duration_ms),
 histogram(%s)
 FROM folded GROUP BY namespace,bucket,service,kind,status,route,overflow`, minuteBucketSQL("s.start_time"), keys, endpointRouteLimit, endpointRouteLimit, rollupsql.Bin("duration_ms"))
}

// The key cursor is ordered by bucket. Bind each chunk to the same pinned
// catalog, pruned to the first and last minute in that chunk.
func refreshDashboardRollups(ctx context.Context, tx rollupSQL, bind func(queryrows.Window) error) (int64, error) {
	var affected int64
	for _, family := range []string{"endpoint", "receiver"} {
		err := forAffectedKeys(ctx, tx, serviceRollupAffectedKeysSQL, []any{family},
			"", serviceRollupAffectedKeyExpr, func(in string, args []any) error {
				key := func(bucket string) string {
					return "struct_pack(namespace := namespace,bucket := " + bucket + ",service := service)" + in
				}
				keys := key("bucket")
				lo := time.Unix(0, args[1].(int64)).UTC()
				hi := time.Unix(0, args[len(args)-2].(int64)).UTC().Truncate(time.Minute).Add(time.Minute)
				// The driver cannot bind a Go timestamp at DuckDB's finite
				// limits. Pass UTC nanosecond text through the existing
				// TIMESTAMP_NS parameters, including the terminal open bound.
				upper := hi.Format(time.RFC3339Nano)
				if hi.After(allTime.End) {
					upper = "infinity"
					hi = allTime.End
				}
				if err := bind(queryrows.Window{Start: lo, End: hi}); err != nil {
					return err
				}
				type target struct {
					table  string
					insert string
				}
				var targets []target
				if family == "endpoint" {
					targets = []target{{"endpoint_rollup", endpointRollupInsertSQL(key(minuteBucketSQL("s.start_time")))}}
				} else {
					targets = []target{
						{"receiver_rollup", receiverRollupInsertSQL(key(minuteBucketSQL("m.time")))},
						{"receiver_entity_rollup", receiverEntityRollupInsertSQL(keys)},
					}
				}
				bounds := append(args, lo.Format(time.RFC3339Nano), upper)
				for _, t := range targets {
					if _, err := tx.ExecContext(ctx, "DELETE FROM "+t.table+" WHERE "+keys+" AND bucket>=?::TIMESTAMP_NS AND bucket<?::TIMESTAMP_NS", bounds...); err != nil {
						return fmt.Errorf("%s/delete: %w", t.table, err)
					}
					res, err := tx.ExecContext(ctx, t.insert, bounds...)
					if err != nil {
						return fmt.Errorf("%s/insert: %w", t.table, err)
					}
					n, err := res.RowsAffected()
					if err != nil {
						return err
					}
					affected += n
				}
				return nil
			})
		if err != nil {
			return 0, err
		}
	}
	return affected, nil
}
