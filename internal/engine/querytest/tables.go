// Package querytest builds mutable fixtures; production reads immutable Parquet.
package querytest

import (
	"database/sql"
	"fmt"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/rollupsql"
	"github.com/labstack/pitot/internal/telemetry"
)

// types are the engine types the raw relation reads from each physical type.
var types = map[telemetry.Type]string{
	telemetry.String: "VARCHAR", telemetry.Int32: "INTEGER", telemetry.Int64: "BIGINT", telemetry.Uint32: "UINTEGER",
	telemetry.Uint64: "UBIGINT", telemetry.Float64: "DOUBLE", telemetry.Bool: "BOOLEAN", telemetry.Time: "TIMESTAMP_NS",
	telemetry.Variant: "VARIANT",
}

// createTable mirrors a signal's raw relation; derived columns are generated.
func createTable(s *telemetry.Signal) string {
	var columns []string
	for _, c := range s.Columns {
		if c.Private {
			continue
		}
		column := "  " + c.Name + " " + types[c.Type]
		if c.List {
			column += "[]"
		}
		if !c.Stored() {
			column += " GENERATED ALWAYS AS (" + c.Expr + ")"
		}
		columns = append(columns, column)
	}
	return "CREATE TABLE IF NOT EXISTS telemetry." + s.Name + " (\n" + strings.Join(columns, ",\n") + "\n);"
}

func CreateTables(db *sql.DB, createCaches func(*sql.DB) error) error {
	if _, err := db.Exec(`CREATE SCHEMA IF NOT EXISTS telemetry`); err != nil {
		return fmt.Errorf("create telemetry schema: %w", err)
	}
	for _, signal := range telemetry.Signals {
		if _, err := db.Exec(createTable(signal)); err != nil {
			return fmt.Errorf("create table: %w", err)
		}
	}
	return createCaches(db)
}

// CreateSummaryFixtures supplies mutable inputs for consumer-only SQL tests.
func CreateSummaryFixtures(t testing.TB, db *sql.DB) {
	t.Helper()
	for _, name := range []string{"span_rollup", "service_rollup", "log_rollup", "resource_rollup"} {
		if _, err := db.Exec("CREATE TABLE " + name + " AS SELECT * EXCLUDE(batch_id) FROM read_" + name + " WHERE false"); err != nil {
			t.Fatal(err)
		}
	}
}

// SeedSpanRollup represents a minute of constant-duration spans split by status.
func SeedSpanRollup(t testing.TB, db *sql.DB, at time.Time, namespace, service, kind string, spans, errors int, duration float64) {
	t.Helper()
	for _, status := range []string{"STATUS_CODE_OK", "STATUS_CODE_ERROR"} {
		n := spans - errors
		if status == "STATUS_CODE_ERROR" {
			n = errors
		}
		if n == 0 {
			continue
		}
		_, err := db.Exec(`INSERT INTO span_rollup VALUES ($1,$2,$3,$4,$5,$6,$6*$7::DOUBLE,$7,$7,map([`+rollupsql.Bin("$7::DOUBLE")+`],[$6::UBIGINT]))`, namespace, at, service, kind, status, n, duration)
		if err != nil {
			t.Fatal(err)
		}
	}
}

var spanBatchSequence atomic.Uint64

// CommitSpans publishes a constant-duration population for snapshot-backed readers.
func CommitSpans(t testing.TB, repo *telemetrystore.Repository, at time.Time, namespace, service, kind string, count, errors int, duration float64) {
	t.Helper()
	batch := telemetrystore.Batch{ID: fmt.Sprintf("spans-%d", spanBatchSequence.Add(1))}
	for i := range count {
		status := "STATUS_CODE_OK"
		if i < errors {
			status = "STATUS_CODE_ERROR"
		}
		batch.Spans = append(batch.Spans, telemetry.Span{Namespace: namespace, ServiceName: service, Kind: kind, StartUnixNanos: at.UnixNano(), EndUnixNanos: at.Add(time.Duration(duration * float64(time.Millisecond))).UnixNano(), DurationMS: duration, StatusCode: status})
	}
	if err := repo.Commit(t.Context(), batch); err != nil {
		t.Fatal(err)
	}
}
