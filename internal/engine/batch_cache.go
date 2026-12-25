package engine

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/labstack/pitot/internal/engine/writegate"
	"github.com/labstack/pitot/internal/metrics"
	"github.com/labstack/pitot/internal/queryrows"
	"github.com/labstack/pitot/internal/readpressure"
	"github.com/labstack/pitot/internal/telemetry"
)

// readCacheVersion covers the schema and semantics of DuckDB's read caches:
// the rollups and their progress, version history, and the per-batch read
// caches. They are derived from immutable Parquet, so a mismatch drops them
// together and they rebuild. Bump it whenever one's shape or the meaning of
// its rows changes.
//
// anomaly_log is not one of them: it holds detector output that nothing can
// rebuild, so the drop keeps it. Its table is created once; any change to its
// schema must be a separate, explicit migration step.
const readCacheVersion = 22

const (
	readCacheBatchLimit = 64
	// Amortize per-pass statements and bounded pressure pauses without
	// allowing a pass to grow with retained history. File count stays capped.
	readCacheRowBudget = 256000
)

// CreateCacheTables creates DuckDB's tables: the rebuildable read caches and
// the anomaly history. The telemetry rows themselves live in immutable Parquet
// batches.
func CreateCacheTables(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err = tx.Exec(`CREATE TABLE IF NOT EXISTS read_cache_version (version INTEGER)`); err != nil {
		return err
	}
	var version int
	err = tx.QueryRow(`SELECT coalesce(max(version),0) FROM read_cache_version`).Scan(&version)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS rollup_schema_version (version INTEGER)`); err != nil {
		return err
	}
	var rollupVersion int
	if err := tx.QueryRow(`SELECT coalesce(max(version),0) FROM rollup_schema_version`).Scan(&rollupVersion); err != nil {
		return err
	}
	if version != readCacheVersion || rollupVersion != rollup_schema_version {
		// Enumerate physical tables first. Older caches used the public rollup
		// names as tables. After their removal those names can only be views.
		rows, err := tx.Query(`SELECT table_name FROM duckdb_tables() WHERE database_name=current_database() AND schema_name='main' AND NOT temporary AND table_name NOT IN ('read_cache_version','anomaly_log')`)
		if err != nil {
			return err
		}
		var tables []string
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				rows.Close()
				return err
			}
			tables = append(tables, name)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		for _, name := range tables {
			if _, err := tx.Exec(`DROP TABLE "` + strings.ReplaceAll(name, `"`, `""`) + `"`); err != nil {
				return err
			}
		}
		for _, name := range additiveRollups {
			if _, err := tx.Exec("DROP VIEW IF EXISTS " + name); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`CREATE TABLE rollup_schema_version (version INTEGER)`); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO rollup_schema_version VALUES (?)`, rollup_schema_version); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM read_cache_version`); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO read_cache_version VALUES (?)`, readCacheVersion); err != nil {
			return err
		}
	}
	for _, stmt := range []string{
		createServiceRollupTable,
		createSpanRollupTable, createLogRollupTable, createEndpointRollupTable, createReceiverRollupTable, createResourceRollupTable, createReceiverEntityRollupTable,
		createEdgeRollupTable,
		createRollupStateTable,
		createVersionRollupTable,
		createVersionBatchesTable,
		createAnomalyLogTable,
		`CREATE TABLE IF NOT EXISTS read_edge_buckets (namespace VARCHAR, bucket TIMESTAMPTZ_NS, spans BIGINT)`,
		`CREATE TABLE IF NOT EXISTS read_metric_names (batch_id VARCHAR,name VARCHAR)`,
		`CREATE TABLE IF NOT EXISTS read_batches (batch_id VARCHAR PRIMARY KEY)`,
		`CREATE TABLE IF NOT EXISTS read_resource_seconds (batch_id VARCHAR,signal VARCHAR,namespace VARCHAR,service VARCHAR,resource VARIANT,bucket TIMESTAMP_NS,first_seen TIMESTAMPTZ_NS,last_seen TIMESTAMPTZ_NS)`,
		`CREATE TABLE IF NOT EXISTS read_resource_inventory (batch_id VARCHAR,signal VARCHAR,namespace VARCHAR,service VARCHAR,resource VARIANT,first_seen TIMESTAMPTZ_NS,last_seen TIMESTAMPTZ_NS)`,
		createTraceExemplarsTable,
	} {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(createReceiverPointsView); err != nil {
		return err
	}
	return tx.Commit()
}
func batchMarkers(ctx context.Context, db snapshotSQL) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT batch_id FROM read_batches`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	markers := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		markers[id] = true
	}
	return markers, rows.Err()
}
func idsSQL(ids []string) string {
	if len(ids) == 0 {
		return "NULL"
	}
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = sqlLiteral(id)
	}
	return strings.Join(quoted, ",")
}

// RefreshReadCaches acknowledges complete immutable files, not an ingest-time
// watermark. A pass only aggregates its selected batches: it never rebuilds a
// retained-history index. Contributions and acknowledgements commit together.
func (d *Duck) RefreshReadCaches(ctx context.Context) (int64, error) {
	rows, _, err := d.refreshReadCaches(ctx)
	return rows, err
}

// clock is the read-cache backoff clock: the test-replaceable d.now, or
// time.Now for a Duck assembled without NewDuck.
func (d *Duck) clock() time.Time {
	if d.now == nil {
		return time.Now()
	}
	return d.now()
}

// refreshReadCaches also reports whether pending files remain beyond the
// pass's budget, so the worker repeats at once only while it is behind.
func (d *Duck) refreshReadCaches(ctx context.Context) (rows int64, backlog bool, err error) {
	started := time.Now()
	didWork := false
	defer func() {
		result := metrics.RollupSuccess
		if err != nil {
			result = metrics.RollupError
		} else if !didWork {
			result = metrics.RollupNoop
		}
		metrics.RecordRollupComponent(metrics.RollupReadCache, result, rows, time.Since(started).Seconds())
	}()

	unlock, err := d.cacheGate.LockContext(ctx, writegate.ReadCache)
	if err != nil {
		return 0, false, err
	}
	defer unlock()
	ctx = readpressure.WithSignal(ctx, &d.readPressure)
	background, err := d.lockBackground(ctx, cacheBackground)
	if err != nil {
		return 0, false, err
	}
	defer background()
	pin := d.pinParquet()
	defer d.unpinParquet(pin)
	if err := d.applyCacheTransfers(ctx); err != nil {
		return 0, true, err
	}
	// BatchMetadata returns a shared, read-only snapshot; clone it before sorting.
	batches := slices.Clone(d.repository.Parquet.BatchMetadata())
	markers, err := batchMarkers(ctx, d.writer())
	if err != nil {
		return 0, false, err
	}
	active := map[string]bool{}
	for _, b := range batches {
		active[b.ID] = true
	}
	stale := []string{}
	for id := range markers {
		if !active[id] {
			publishing := d.pendingCacheTransfer(id, false)
			if !publishing {
				stale = append(stale, id)
			}
		}
	}
	sort.SliceStable(batches, func(i, j int) bool { return newestBatchEvent(batches[i]) < newestBatchEvent(batches[j]) })
	pendingCount, pendingSpans := 0, 0
	for _, b := range batches {
		if !markers[b.ID] && b.Spans+b.Logs+b.Metrics > 0 {
			pendingCount++
			pendingSpans += b.Spans
		}
	}
	metrics.ReadCachePendingBatches.Set(float64(pendingCount))
	metrics.ReadCachePendingSpans.Set(float64(pendingSpans))
	// Newest files go first, so a file left behind would wait for a pass with
	// nothing newer pending, which steady ingest never leaves: a large
	// compacted output stayed uncached, and scanned raw by every ranking, for
	// minutes. The oldest file a pass leaves leads the next one, so every file
	// leads within as many passes as there are older files.
	//
	// A failed pass of several files rolls all of them back and names none.
	// Its files then run in halves, alone, until each failing one fails
	// alone: about log2(64) passes per failing file, while the rest cache as
	// their halves succeed.
	// A file that fails alone is left out of every pass until its retry time,
	// so it neither retries every second nor takes newer files down with it.
	// Its record ends when it caches or leaves the catalog.
	now := d.clock()
	for id := range d.cacheFailures {
		if markers[id] || !active[id] {
			delete(d.cacheFailures, id)
		}
	}
	cooling := func(id string) bool {
		f, ok := d.cacheFailures[id]
		return ok && now.Before(f.retry)
	}
	eligible := func(b telemetry.BatchMetadata) bool {
		return !markers[b.ID] && !d.pendingCacheTransfer(b.ID, true) && !cooling(b.ID)
	}
	waiting := pendingCount
	for _, b := range batches {
		if cooling(b.ID) && !markers[b.ID] && b.Spans+b.Logs+b.Metrics > 0 {
			waiting--
		}
	}
	pending := []telemetry.BatchMetadata{}
	selected := 0
	add := func(b telemetry.BatchMetadata) {
		pending = append(pending, b)
		if b.Spans+b.Logs+b.Metrics > 0 {
			selected++
		}
	}
	// Suspect groups run first, one per pass, alone and without stale
	// removals, so a failure narrows them; a cached, vanished or cooling
	// suspect drops out of its group.
	var suspects []telemetry.BatchMetadata
	for len(d.cacheSuspects) > 0 && len(suspects) == 0 {
		for _, id := range d.cacheSuspects[0] {
			if i := slices.IndexFunc(batches, func(b telemetry.BatchMetadata) bool { return b.ID == id }); i >= 0 && eligible(batches[i]) {
				suspects = append(suspects, batches[i])
			}
		}
		if len(suspects) == 0 {
			d.cacheSuspects = d.cacheSuspects[1:]
		}
	}
	half := (len(suspects) + 1) / 2
	if len(suspects) > 0 {
		for _, b := range suspects[:half] {
			add(b)
		}
		stale = nil
		d.cacheRetried = false
	} else {
		// A failed file due for retry leads, oldest first, before the oldest
		// file the last pass left, but never two passes running: the worker's own
		// backoff after a failed retry is never shorter than the file's, so a
		// retry would otherwise be due at every wake and newer files never run.
		lead, retrying := d.cacheBlocked, false
		for _, b := range batches {
			if _, failed := d.cacheFailures[b.ID]; failed && eligible(b) && !d.cacheRetried {
				lead, retrying = b.ID, true
				break
			}
		}
		d.cacheRetried = retrying
		d.cacheBlocked = ""
		for _, b := range batches {
			if lead != "" && b.ID == lead && eligible(b) {
				add(b)
				break
			}
		}
		if len(pending) == 0 {
			lead = ""
		}
		// The lead is extra: newer files keep their own budget, so a run of large
		// old leads, as in a cold rebuild, never holds back fresh data.
		if !retrying || lead == "" {
			leading, freshRows := len(pending), 0
			for i := len(batches) - 1; i >= 0 && len(pending) < readCacheBatchLimit; i-- {
				// A failed file runs only as a retry, alone.
				if _, failed := d.cacheFailures[batches[i].ID]; failed || batches[i].ID == lead || !eligible(batches[i]) {
					continue
				}
				rows := batches[i].Spans + batches[i].Logs + batches[i].Metrics
				// A complete file is indivisible. Admit one oversized file to make
				// progress, otherwise bound new work by rows as well as file count.
				if len(pending) > leading && freshRows+rows > readCacheRowBudget {
					break
				}
				add(batches[i])
				freshRows += rows
			}
		}
		picked := make(map[string]bool, len(pending))
		for _, b := range pending {
			picked[b.ID] = true
		}
		for _, b := range batches {
			if _, failed := d.cacheFailures[b.ID]; !picked[b.ID] && eligible(b) && !failed {
				d.cacheBlocked = b.ID
				break
			}
		}
	}
	if len(pending) == 0 && len(stale) == 0 {
		return 0, false, nil
	}
	didWork = true
	// Keep the bounded multi-file SQL kernel: per-file transactions spend
	// more time preparing statements than aggregating rows under steady ingest.
	// Yield between these cache batches, never before the first unit of work.
	if d.cachePassStarted {
		if err := d.readPressure.Yield(ctx); err != nil {
			return 0, true, err
		}
	}
	d.cachePassStarted = true
	rows, err = d.cacheBatches(ctx, pending, stale)
	// A group's failed half becomes a group of its own, ahead of the rest of
	// its group; files leave a group as they cache or fail alone.
	failedAlone := err != nil && ctx.Err() == nil && len(pending) == 1
	switch {
	case ctx.Err() != nil:
	case err == nil || failedAlone:
		if len(suspects) > 0 {
			d.cacheSuspects = slices.Delete(d.cacheSuspects, 0, 1)
			if rest := suspects[half:]; len(rest) > 0 {
				d.cacheSuspects = slices.Insert(d.cacheSuspects, 0, batchIDs(rest))
			}
		}
	case len(suspects) > 0:
		d.cacheSuspects = slices.Delete(d.cacheSuspects, 0, 1)
		d.cacheSuspects = slices.Insert(d.cacheSuspects, 0, batchIDs(suspects[:half]), batchIDs(suspects[half:]))
	default:
		d.cacheSuspects = [][]string{batchIDs(pending)}
	}
	if err == nil {
		for _, b := range pending {
			delete(d.cacheFailures, b.ID)
		}
	}
	if failedAlone {
		if d.cacheFailures == nil {
			d.cacheFailures = map[string]cacheFailure{}
		}
		f := d.cacheFailures[pending[0].ID]
		f.failures++
		f.retry = d.clock().Add(min(time.Second<<min(f.failures-1, 6), time.Minute))
		d.cacheFailures[pending[0].ID] = f
	}

	// A file waiting out its retry is not backlog: the worker need not spin.
	return rows, err == nil && selected < waiting, err
}

// cacheFailure is a file that failed alone: it is left out of every pass
// until retry, then runs alone. failures counts its failed solo passes.
type cacheFailure struct {
	failures int
	retry    time.Time
}

func (d *Duck) cacheBatches(ctx context.Context, batches []telemetry.BatchMetadata, stale []string) (int64, error) {
	tx, err := d.writer().BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	var written int64
	exec := func(stmt string) error {
		result, err := tx.ExecContext(ctx, stmt)
		if err == nil && (strings.HasPrefix(stmt, "INSERT INTO read_") && !strings.HasPrefix(stmt, "INSERT INTO read_batches") || strings.HasPrefix(stmt, "MERGE INTO read_")) {
			n, e := result.RowsAffected()
			if e != nil {
				return e
			}
			written += n
		}
		return err
	}
	if len(stale) > 0 {
		for _, table := range []string{"read_service_rollup", "read_resource_rollup", "read_span_rollup", "read_log_rollup", "read_resource_inventory", "read_resource_seconds", "read_metric_names", "read_trace_exemplars", "read_batches"} {
			if err := exec("DELETE FROM " + table + " WHERE batch_id IN (" + idsSQL(stale) + ")"); err != nil {
				return 0, err
			}
		}
	}
	// Each aggregation scans only the pass's new files.
	sources := make(map[string]string, len(telemetry.Signals))
	for _, s := range telemetry.Signals {
		rows := d.batchSource(s.Name, batches)
		sources[s.Name] = rows
		if rows != "" {
			clock := s.Clock()
			if s.Name != "metrics" {
				if err := exec("INSERT INTO read_resource_rollup " + resourcePartial(s.Name, clock, rows)); err != nil {
					return 0, err
				}
			}
			// Materialize only this pass's resource-seconds once. Inventory can
			// fold their exact extrema without decoding every raw point again.
			// The temporary table avoids scanning retained cache contributions.
			if err := exec(`CREATE OR REPLACE TEMP TABLE cache_new_resource_seconds AS SELECT batch_id,` + sqlLiteral(s.Name) + ` AS signal,namespace,service,resource,date_trunc('second',` + clock + `::TIMESTAMP_NS) AS bucket,min(` + clock + `) AS first_seen,max(` + clock + `) AS last_seen FROM (` + rows + `) GROUP BY batch_id,namespace,service,resource,bucket`); err != nil {
				return 0, err
			}
			if err := exec(`INSERT INTO read_resource_seconds SELECT * FROM cache_new_resource_seconds`); err != nil {
				return 0, err
			}
			if err := exec(`INSERT INTO read_resource_inventory SELECT batch_id,signal,namespace,service,resource,min(first_seen),max(last_seen) FROM cache_new_resource_seconds GROUP BY batch_id,signal,namespace,service,resource`); err != nil {
				return 0, err
			}
			if err := exec(`DROP TABLE cache_new_resource_seconds`); err != nil {
				return 0, err
			}
		}
	}
	if metrics := sources["metrics"]; metrics != "" {
		if err := exec(`INSERT INTO read_metric_names SELECT DISTINCT batch_id,name FROM (` + metrics + `)`); err != nil {
			return 0, err
		}
	}
	if spans := sources["spans"]; spans != "" {
		// Rank each new partition's spans once; retained rows are never read.
		if err := exec(`CREATE OR REPLACE TEMP TABLE cache_new_exemplar_spans AS SELECT row_number() OVER () AS id,batch_id,coalesce(namespace,'') AS namespace,coalesce(service,'') AS service,
   ` + minuteSQL("start_unix_nano") + ` AS minute,trace_id,start_unix_nano,end_unix_nano-start_unix_nano AS duration,CASE WHEN status='STATUS_CODE_ERROR' THEN 1 ELSE 0 END AS has_error
   FROM (` + spans + `) WHERE trace_id<>''`); err != nil {
			return 0, err
		}
		n, err := insertTraceExemplars(ctx, tx, "cache_new_exemplar_spans")
		if err != nil {
			return 0, err
		}
		written += n
		if err := exec(`DROP TABLE cache_new_exemplar_spans`); err != nil {
			return 0, err
		}
	}
	if len(batches) > 0 {
		if err := insertBatchSummaries(sources, exec); err != nil {
			return 0, err
		}
		var values []string
		for _, b := range batches {
			values = append(values, "("+sqlLiteral(b.ID)+")")
		}
		if err := exec(`INSERT INTO read_batches(batch_id) VALUES ` + strings.Join(values, ",")); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return written, nil
}

// The catalog uses the int64 endpoints as open bounds. DuckDB reserves
// those values, so spell infinity explicitly when constructing SQL.
func timestampNSLiteral(t time.Time) string {
	switch {
	case t.Equal(allTime.End):
		return "'infinity'::TIMESTAMP_NS"
	case t.Equal(allTime.Start):
		return "'-infinity'::TIMESTAMP_NS"
	default:
		return "make_timestamp_ns(" + fmt.Sprint(t.UnixNano()) + ")"
	}
}
func timeLiteral(t time.Time) string {
	return timestampNSLiteral(t) + "::TIMESTAMPTZ_NS"
}
func windowPredicate(column string, w queryrows.Window) string {
	return column + ">=" + timeLiteral(w.Start) + " AND " + column + "<" + timeLiteral(w.End)
}

// scopePredicate restricts rows to the window's namespace and service, if set.
func scopePredicate(w queryrows.Window) string {
	scope := ""
	if w.Namespace != "" {
		scope += " AND namespace=" + sqlLiteral(w.Namespace)
	}
	if w.Service != "" {
		scope += " AND service=" + sqlLiteral(w.Service)
	}
	return scope
}
func (d *Duck) aggregateSources(ctx context.Context, db snapshotSQL, batches []telemetry.BatchMetadata, w queryrows.Window, inventory, traces bool, compiled compiledSnapshot, sources map[string]string) error {
	markers, err := batchMarkers(ctx, db)
	if err != nil {
		return err
	}
	if usesAdditive(compiled) {
		columns, scoped := queryrows.ReadWindowColumns(ctx)
		now := time.Now()
		for _, name := range additiveRollups {
			if _, used := compiled.names[name]; !used {
				continue
			}
			window := allTime
			if w != allTime && (!scoped || windowBoundsColumn(columns, name, "bucket")) {
				window = rollupMinuteWindow(w)
			}
			sources[name] = d.additiveSource(name, batches, markers, window, now)
		}
	}
	if inventory {
		window, ok := queryrows.ReadInventoryWindow(ctx)
		if !ok {
			return fmt.Errorf("resource_inventory requires a logical panel window")
		}
		// Markers and contributions come from the same MVCC snapshot. A hole
		// limits the ingest horizon even when newer batches are already cached.
		fresh := time.Now()
		for _, b := range batches {
			if markers[b.ID] || window.RetainedInventory {
				continue
			}
			for _, signal := range telemetry.Signals {
				bounds, count := batchTime(b, signal.Name)
				if count > 0 && (overlapping(b, signal.Name, window) && bounds.Known && bounds.MinNanos >= window.Start.UnixNano() && bounds.MaxNanos < window.End.UnixNano()) {
					fresh = minTime(fresh, time.Unix(0, b.MinIngestedNanos).Add(-time.Nanosecond))
					break
				}
			}
		}
		queryrows.RecordCoverage(ctx, fresh)
		sources["resource_inventory"] = d.resourceInventorySource(batches, markers, window)
	}
	// Only statements that rank traces pay for the per-batch exemplar source.
	if traces {
		source, err := d.traceExemplarSource(ctx, db, batches, markers, w)
		if err != nil {
			return err
		}
		sources["trace_exemplars"] = source
	}
	return nil
}

func newestBatchEvent(b telemetry.BatchMetadata) int64 {
	newest := int64(-1 << 63)
	for _, s := range telemetry.Signals {
		bounds, count := batchTime(b, s.Name)
		if count > 0 {
			if !bounds.Known {
				return b.MaxIngestedNanos
			}
			newest = max(newest, bounds.MaxNanos)
		}
	}
	return newest
}

// PublishParquetReplacement reuses complete input caches when the SQL leases
// are idle. Busy leases defer the transfer to the refresh worker, without
// delaying the catalog swap or decoding the output again.
func (d *Duck) PublishParquetReplacement(ctx context.Context, output telemetry.BatchMetadata, inputs []string, publish func(context.Context) error) error {
	if len(inputs) == 0 {
		return d.PublishParquet(ctx, publish)
	}
	transfer := &batchCacheTransfer{output: output.ID, inputs: append([]string(nil), inputs...)}
	d.cachePublishMu.Lock()
	d.cacheTransfers = append(d.cacheTransfers, transfer)
	if d.cachePublishing == nil {
		d.cachePublishing = map[string]bool{}
	}
	d.cachePublishing[output.ID] = true
	d.cachePublishMu.Unlock()
	defer func() {
		d.cachePublishMu.Lock()
		delete(d.cachePublishing, output.ID)
		d.cachePublishMu.Unlock()
	}()
	swap := func() error {
		err := d.PublishParquet(ctx, publish)
		d.cachePublishMu.Lock()
		if err == nil {
			transfer.published = true
		} else {
			d.removeCacheTransfer(transfer)
		}
		d.cachePublishMu.Unlock()
		return err
	}
	unlock := d.cacheGate.TryLock(writegate.ReadCache)
	if unlock != nil {
		if err := d.transferBatchCache(ctx, output.ID, inputs); err != nil {
			d.cachePublishMu.Lock()
			d.removeCacheTransfer(transfer)
			d.cachePublishMu.Unlock()
			slog.Warn("compaction cache transfer failed; output will be cached from Parquet", "err", err)
		}
		unlock()
	} else if err := swap(); err != nil {
		return err
	}
	// With a busy cache gate the catalog has already advanced. The version
	// marker can still transfer independently under the analytical gate.
	if err := d.transferVersionMarker(ctx, output, inputs); err != nil {
		slog.Warn("compaction version marker transfer failed; output will be read", "err", err)
	}
	if unlock != nil {
		return swap()
	}
	return nil
}

func (d *Duck) transferBatchCache(ctx context.Context, output string, inputs []string) error {
	background := d.tryLockBackground(cacheBackground)
	if background == nil {
		return nil
	}
	defer background()
	return d.transferBatchCacheLocked(ctx, output, inputs)
}

// Caller holds cacheGate and the background SQL lease.
func (d *Duck) transferBatchCacheLocked(ctx context.Context, output string, inputs []string) error {
	tx, err := d.writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var done bool
	if err := tx.QueryRowContext(ctx, `SELECT count(*)>0 FROM read_batches WHERE batch_id=?`, output).Scan(&done); err != nil {
		return err
	}
	if done {
		return nil
	}
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM read_batches WHERE batch_id IN (`+idsSQL(inputs)+`)`).Scan(&count); err != nil {
		return err
	}
	if count != len(inputs) {
		return nil
	}
	where := " WHERE batch_id IN (" + idsSQL(inputs) + ")"
	for _, name := range additiveRollups {
		merged := mergeRollup(name, "SELECT * FROM read_"+name+where)
		if _, err := tx.ExecContext(ctx, "INSERT INTO read_"+name+" SELECT "+sqlLiteral(output)+",* FROM ("+merged+") folded"); err != nil {
			return err
		}
	}
	for _, stmt := range []string{
		`INSERT INTO read_resource_inventory SELECT ` + sqlLiteral(output) + `,signal,namespace,service,resource,min(first_seen),max(last_seen) FROM read_resource_inventory` + where + ` GROUP BY signal,namespace,service,resource`,
		`INSERT INTO read_resource_seconds SELECT ` + sqlLiteral(output) + `,signal,namespace,service,resource,bucket,min(first_seen),max(last_seen) FROM read_resource_seconds` + where + ` GROUP BY signal,namespace,service,resource,bucket`,
		`INSERT INTO read_metric_names SELECT DISTINCT ` + sqlLiteral(output) + `,name FROM read_metric_names` + where,
		// The inputs' rows hold every span the output's partitions keep, so
		// ranking their union again derives the output's rows exactly.
		`CREATE OR REPLACE TEMP TABLE cache_transfer_exemplar_spans AS SELECT row_number() OVER () AS id,` + sqlLiteral(output) + ` AS batch_id,namespace,service,minute,trace_id,start_unix_nano,duration,has_error FROM read_trace_exemplars` + where,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	if _, err := insertTraceExemplars(ctx, tx, "cache_transfer_exemplar_spans"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DROP TABLE cache_transfer_exemplar_spans`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO read_batches(batch_id) VALUES (?)", output); err != nil {
		return err
	}
	return tx.Commit()
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

func batchIDs(batches []telemetry.BatchMetadata) []string {
	if len(batches) == 0 {
		return nil
	}
	ids := make([]string, len(batches))
	for i, b := range batches {
		ids[i] = b.ID
	}
	return ids
}
