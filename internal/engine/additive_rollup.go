package engine

import (
	"fmt"
	"strings"
	"time"

	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/rollupsql"
	"github.com/labstack/pitot/internal/telemetry"
)

var additiveRollups = []string{"span_rollup", "log_rollup", "resource_rollup", "service_rollup"}

// date_trunc coerces its timestamp argument to microseconds. Floor the signed
// nanoseconds first so a last-nanosecond event stays in its own minute.
func minuteBucketSQL(clock string) string {
	return "make_timestamp_ns(" + minuteSQL("epoch_ns("+clock+")") + ")"
}

func spanPartial(rows string) string {
	return `SELECT batch_id,namespace,` + minuteBucketSQL("start_time") + ` bucket,service,
 coalesce(kind,'') kind,coalesce(status,'') status,count(*) spans,sum(duration_ms) duration_sum,
 min(duration_ms) duration_min,max(duration_ms) duration_max,histogram(` + rollupsql.Bin("duration_ms") + `) hist
 FROM (` + rows + `) s WHERE namespace IS NOT NULL AND service IS NOT NULL AND start_time IS NOT NULL GROUP BY ALL`
}

func logPartial(rows string) string {
	return `SELECT batch_id,namespace,` + minuteBucketSQL("time") + ` bucket,service,coalesce(severity,'') severity,count(*) logs
 FROM (` + rows + `) l WHERE namespace IS NOT NULL AND service IS NOT NULL AND time IS NOT NULL GROUP BY ALL`
}

func resourcePartial(signal, clock, rows string) string {
	// Collapse repeated raw resources before extracting the inventory identity.
	// Regroup after projection: resources that differ only in unrelated OTLP
	// keys still describe one inventory population. Keep the converted version
	// column authoritative and preserve exact event-time extrema.
	return fmt.Sprintf(`WITH resources AS MATERIALIZED (
 SELECT batch_id,namespace,%[4]s bucket,service,resource,_r_service_version,
 min(%[1]s) first_seen,max(%[1]s) last_seen
 FROM (%[3]s) m WHERE namespace IS NOT NULL AND service IS NOT NULL AND %[1]s IS NOT NULL
 GROUP BY batch_id,namespace,bucket,service,resource,_r_service_version),
 projected AS (SELECT batch_id,namespace,bucket,service,
 struct_pack("host.name" := resource['host.name']::VARCHAR,"service.version" := _r_service_version,
 "process.runtime.name" := resource['process.runtime.name']::VARCHAR,"process.runtime.version" := resource['process.runtime.version']::VARCHAR,
 "telemetry.sdk.language" := resource['telemetry.sdk.language']::VARCHAR,"telemetry.sdk.version" := resource['telemetry.sdk.version']::VARCHAR)::VARIANT identity,first_seen,last_seen
 FROM resources)
 SELECT batch_id,namespace,bucket,service,%[2]s AS signal,identity AS resource,min(first_seen) AS first_seen,max(last_seen) AS last_seen FROM projected GROUP BY batch_id,namespace,bucket,service,identity`, clock, sqlLiteral(signal), rows, minuteBucketSQL(clock))
}

// servicePartial includes metric-only service-minutes. The input relations carry
// batch_id so caching several files in one transaction preserves their ownership.
func servicePartial(spans, logs, metrics string) string {
	var parts []string
	if spans != "" {
		parts = append(parts, `SELECT batch_id,namespace,bucket,service,spans,
 CASE WHEN `+rollupsql.Served+` THEN spans ELSE 0 END served_spans,
 CASE WHEN status='STATUS_CODE_ERROR' THEN spans ELSE 0 END error_spans,0 log_count FROM (`+spans+`) s`)
	}
	if logs != "" {
		parts = append(parts, `SELECT batch_id,namespace,bucket,service,0 spans,0 served_spans,0 error_spans,logs log_count FROM (`+logs+`) l`)
	}
	if metrics != "" {
		parts = append(parts, `SELECT DISTINCT batch_id,namespace,bucket,service,0 spans,0 served_spans,0 error_spans,0 log_count FROM (`+metrics+`) m WHERE signal='metrics'`)
	}
	return "SELECT batch_id,namespace,bucket,service," + serviceSums + " FROM (" + strings.Join(parts, " UNION ALL ") + ") p WHERE service<>'' GROUP BY batch_id,namespace,bucket,service"
}

const serviceSums = "sum(spans)::BIGINT spans,sum(served_spans)::BIGINT served_spans,sum(error_spans)::BIGINT error_spans,sum(log_count)::BIGINT log_count"

// Materialize only this pass's partials. The service counts reuse them without
// decoding the new files twice or searching retained tables for new batch IDs.
func insertBatchSummaries(sources map[string]string, exec func(string) error) error {
	inputs := map[string]string{}
	var temporary []string
	for _, signal := range telemetry.Signals {
		rows := sources[signal.Name]
		if rows == "" {
			continue
		}
		var name, partial string
		switch signal.Name {
		case "spans":
			name, partial = "span_rollup", spanPartial(rows)
		case "logs":
			name, partial = "log_rollup", logPartial(rows)
		case "metrics":
			name, partial = "resource_rollup", resourcePartial(signal.Name, signal.Clock(), rows)
		}
		temp := "cache_new_" + name
		if err := exec("CREATE TEMP TABLE " + temp + " AS " + partial); err != nil {
			return err
		}
		temporary = append(temporary, temp)
		inputs[signal.Name] = "SELECT * FROM " + temp
		if err := exec("INSERT INTO read_" + name + " " + inputs[signal.Name]); err != nil {
			return err
		}
	}
	if len(inputs) == 0 {
		return nil
	}
	if err := exec("INSERT INTO read_service_rollup " + servicePartial(inputs["spans"], inputs["logs"], inputs["metrics"])); err != nil {
		return err
	}
	for _, table := range temporary {
		if err := exec("DROP TABLE " + table); err != nil {
			return err
		}
	}
	return nil
}

// mergeRollup is shared by snapshot reads and compaction. Its result has one
// row per logical key, independently of how the catalog partitions the input.
func mergeRollup(name, partials string) string {
	src := " FROM (" + partials + ") p"
	switch name {
	case "service_rollup":
		return "SELECT namespace,bucket,service," + serviceSums + src + " GROUP BY namespace,bucket,service"
	case "log_rollup":
		return "SELECT namespace,bucket,service,severity,sum(logs)::BIGINT logs" + src + " GROUP BY namespace,bucket,service,severity"
	case "resource_rollup":
		return "SELECT namespace,bucket,service,signal,resource,min(first_seen) first_seen,max(last_seen) last_seen" + src + " GROUP BY namespace,bucket,service,signal,resource"
	case "span_rollup":
		return `WITH partials AS NOT MATERIALIZED (` + partials + `),
 totals AS (SELECT namespace,bucket,service,kind,status,sum(spans)::BIGINT spans,sum(duration_sum) duration_sum,
 min(duration_min) duration_min,max(duration_max) duration_max FROM partials GROUP BY namespace,bucket,service,kind,status),
 entries AS (SELECT namespace,bucket,service,kind,status,unnest(map_entries(hist)) e FROM partials),
 bins AS (SELECT namespace,bucket,service,kind,status,e.key k,sum(e.value)::UBIGINT n FROM entries GROUP BY namespace,bucket,service,kind,status,k),
 histograms AS (SELECT namespace,bucket,service,kind,status,map_from_entries(list(struct_pack(key := k,value := n) ORDER BY k)) hist
 FROM bins GROUP BY namespace,bucket,service,kind,status)
 SELECT totals.*,hist FROM totals JOIN histograms USING(namespace,bucket,service,kind,status)`
	default:
		panic("unknown additive rollup " + name)
	}
}

// batchSource reads only files carrying this signal and supplies their immutable IDs.
func (d *Duck) batchSource(signal string, batches []telemetry.BatchMetadata) string {
	var selected []telemetry.BatchMetadata
	for _, b := range batches {
		if _, count := batchTime(b, signal); count > 0 {
			selected = append(selected, b)
		}
	}
	if len(selected) == 0 {
		return ""
	}
	physical := strings.Replace(d.physicalSource(signal, selected), "SELECT ", "SELECT filename AS __pitot_filename,", 1)
	return strings.Replace(cleanSource(signal, physical), "SELECT\n", "SELECT "+d.batchIDColumn(signal, "__pitot_filename")+" AS batch_id,\n", 1)
}

// A minute summary needs every event in its boundary buckets. Clamp before
// converting to Unix nanoseconds, whose range is narrower than time.Time's.
func rollupMinuteWindow(w queryrows.Window) queryrows.Window {
	nanos := func(t time.Time) int64 {
		if t.Before(allTime.Start) {
			return firstFiniteNanos
		}
		if t.After(allTime.End) {
			return allTime.End.UnixNano()
		}
		return max(t.UnixNano(), firstFiniteNanos)
	}
	end := nanos(w.End)
	hi := floorMinute(end)
	if hi < end {
		hi = nextMinute(hi)
	}
	return queryrows.Window{Start: time.Unix(0, floorMinute(nanos(w.Start))).UTC(), End: time.Unix(0, hi).UTC()}
}

func (d *Duck) additiveSource(name string, batches []telemetry.BatchMetadata, markers map[string]bool, window queryrows.Window, now time.Time) string {
	// Cached service/resource rows can combine signals. Include each active ID
	// once if any contributing signal overlaps. Raw file lists are per signal.
	var cached []string
	raw := make(map[string][]telemetry.BatchMetadata)
	for _, b := range batches {
		for _, s := range telemetry.Signals {
			if name == "span_rollup" && s.Name != "spans" || name == "log_rollup" && s.Name != "logs" {
				continue
			}
			if !overlapping(b, s.Name, window) {
				continue
			}
			if markers[b.ID] {
				cached = append(cached, b.ID)
				break
			}
			raw[s.Name] = append(raw[s.Name], b)
		}
	}
	cachedRows := "SELECT * FROM read_" + name + " WHERE batch_id IN (" + idsSQL(cached) + ")"
	if window != allTime {
		cachedRows += " AND bucket>=" + timestampNSLiteral(window.Start) + " AND bucket<" + timestampNSLiteral(window.End)
	}
	parts := []string{cachedRows}
	var spans, logs, metrics string
	for _, s := range telemetry.Signals {
		rows := d.batchSource(s.Name, raw[s.Name])
		if rows == "" {
			continue
		}
		if window != allTime {
			rows = "SELECT * FROM (" + rows + ") raw_rows WHERE " + windowPredicate(s.Clock(), window)
		}
		var partial string
		switch {
		case name == "resource_rollup":
			partial = resourcePartial(s.Name, s.Clock(), rows)
		case s.Name == "metrics":
			metrics = "SELECT batch_id,namespace," + minuteBucketSQL("time") + " bucket,service,'metrics' signal FROM (" + rows + ") m WHERE namespace IS NOT NULL AND time IS NOT NULL"
		case s.Name == "spans":
			partial = spanPartial(rows)
			spans = partial
		case s.Name == "logs":
			partial = logPartial(rows)
			logs = partial
		}
		if name != "service_rollup" {
			parts = append(parts, "("+partial+")")
		}
	}
	if name == "service_rollup" && (spans != "" || logs != "" || metrics != "") {
		parts = append(parts, servicePartial(spans, logs, metrics))
	}
	partials := strings.Join(parts, " UNION ALL ")
	var bounds []string
	if cutoff, ok := d.cfg.RetentionCutoff(now); ok {
		bounds = append(bounds, fmt.Sprintf("bucket>=make_timestamp_ns(%d)", floorMinute(cutoff)))
	}
	if d.cfg.IngestMaxFutureSkew > 0 {
		bounds = append(bounds, fmt.Sprintf("bucket<=make_timestamp_ns(%d)", d.cfg.LatestEventTime(now).UnixNano()))
	}
	if len(bounds) > 0 {
		partials = "SELECT * FROM (" + partials + ") retained WHERE " + strings.Join(bounds, " AND ")
	}
	return mergeRollup(name, partials)
}

func usesAdditive(compiled compiledSnapshot) bool {
	for _, name := range additiveRollups {
		if _, ok := compiled.names[name]; ok {
			return true
		}
	}
	return false
}
