package engine

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/labstack/pitot/internal/rollupsql"
)

func logRollupInsertSQL(keys string) string {
	return `INSERT INTO log_rollup
 SELECT l.namespace,date_trunc('minute',l.time::TIMESTAMP_NS),l.service,coalesce(l.severity,''),count(*)
 FROM logs l WHERE ` + keys + `
 AND l.time >= ?::TIMESTAMP_NS::TIMESTAMPTZ_NS AND l.time < ?::TIMESTAMP_NS::TIMESTAMPTZ_NS
 GROUP BY ALL`
}

// Read the canonical dedicated route column, including semconv conversion and
// spill semantics. Its Parquet predicate also skips files without routes.
// Rank route populations before building histograms, then fold the rest before
// aggregation. The overflow row keeps every eligible span, including its errors
// and duration distribution; retained routes can vary between minutes. Queries
// selecting individual routes therefore stay raw.
func endpointRollupInsertSQL(keys string) string {
	return fmt.Sprintf(`INSERT INTO endpoint_rollup
 WITH eligible AS MATERIALIZED (
 SELECT s.namespace,date_trunc('minute',s.start_time::TIMESTAMP_NS) bucket,s.service,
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
 FROM folded GROUP BY namespace,bucket,service,kind,status,route,overflow`, keys, endpointRouteLimit, endpointRouteLimit, rollupsql.Bin("duration_ms"))
}

func insertDashboardRollups(ctx context.Context, tx rollupSQL, lo, hi time.Time) (sql.Result, error) {
	if err := insertSpanAndLogRollups(ctx, tx, lo, hi); err != nil {
		return nil, err
	}
	for _, signal := range []string{"spans", "logs", "metrics"} {
		clock := "m.time"
		if signal == "spans" {
			clock = "m.start_time"
		}
		minute := "date_trunc('minute'," + clock + "::TIMESTAMP_NS)"
		err := forAffectedKeys(ctx, tx, serviceRollupAffectedKeysSQL, nil,
			"struct_pack(namespace := m.namespace,bucket := "+minute+",service := m.service)", serviceRollupAffectedKeyExpr,
			func(keys string, args []any) error {
				statements := []string{resourceRollupInsertSQL(signal, clock, keys)}
				switch signal {
				case "spans":
					statements = append(statements, endpointRollupInsertSQL(strings.ReplaceAll(keys, "m.", "s.")))
				case "metrics":
					statements = append(statements, receiverRollupInsertSQL(keys), receiverEntityRollupInsertSQL(strings.ReplaceAll(keys, minute, "m.bucket")))
				}
				for _, statement := range statements {
					if _, err := tx.ExecContext(ctx, statement, append(args, lo, hi)...); err != nil {
						return err
					}
				}
				return nil
			})
		if err != nil {
			return nil, err
		}
	}
	return tx.ExecContext(ctx, serviceRollupCountsSQL, lo, hi)
}
