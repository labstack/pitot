package engine

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/engine/writegate"
)

// Both rollups and read-cache passes hold a pin while using background SQL.
// Optional cache transfers must not park compaction behind either reader.
func TestCompactionPublishesDuringBackgroundReads(t *testing.T) {
	for _, warm := range []bool{false, true} {
		for _, cacheReader := range []bool{false, true} {
			t.Run(fmt.Sprintf("warm=%t/cache_reader=%t", warm, cacheReader), func(t *testing.T) {
				d, repo := newBatchCacheTest(t)
				commitCurrentBatches(t, repo, "input", 24, time.Now().UTC().Add(-2*time.Minute))
				if warm {
					if _, err := d.RefreshReadCaches(t.Context()); err != nil {
						t.Fatal(err)
					}
					if _, err := d.RefreshVersionRollup(t.Context()); err != nil {
						t.Fatal(err)
					}
				}
				pin := d.pinParquet()
				released := false
				defer func() {
					if !released {
						d.unpinParquet(pin)
					}
				}()
				// Release the simulated reader before cleanup, even on a failed assertion.
				func() {
					lane := analyticalBackground
					unlock := d.writeGate.Lock(writegate.RollupEdge)
					if cacheReader {
						unlock()
						lane = cacheBackground
						unlock = d.cacheGate.Lock(writegate.ReadCache)
					}
					defer unlock()
					background, err := d.lockBackground(t.Context(), lane)
					if err != nil {
						t.Fatal(err)
					}
					defer background()
					ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
					defer cancel()
					for pass := range 3 {
						if n, err := repo.CompactParquet(ctx, d, 8); err != nil || n != 8 {
							t.Fatalf("pass %d stopped publishing behind a background reader: compacted=%d err=%v", pass, n, err)
						}
					}
					// Check before the version worker gets a chance to scan the outputs.
					for _, output := range repo.Parquet.BatchMetadata() {
						var marked bool
						err := d.DB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM version_rollup_batches WHERE batch_id=? AND max_ingested=?)`, output.ID, output.MaxIngestedNanos).Scan(&marked)
						if want := warm && cacheReader; err != nil || marked != want {
							t.Fatalf("version marker for %s = %t, want %t: %v", output.ID, marked, want, err)
						}
					}
					if n, err := repo.CollectRetiredParquet(); err != nil || n != 0 {
						t.Fatalf("collected %d pinned inputs: %v", n, err)
					}
				}()
				// Drain deferred transfers and cold outputs, then check that each
				// input contributed exactly once.
				for {
					_, pending, err := d.refreshReadCaches(t.Context())
					if err != nil {
						t.Fatal(err)
					}
					if !pending {
						break
					}
				}
				if _, err := d.RefreshVersionRollup(t.Context()); err != nil {
					t.Fatal(err)
				}
				var spans, logs, metrics int
				if err := d.QueryRowScan(t.Context(), []any{&spans, &logs, &metrics},
					`SELECT (SELECT count(*) FROM spans),(SELECT count(*) FROM logs),(SELECT count(*) FROM metrics)`); err != nil {
					t.Fatal(err)
				}
				if spans != 24 || logs != 24 || metrics != 24 {
					t.Fatalf("rows after publication: spans=%d logs=%d metrics=%d", spans, logs, metrics)
				}
				var markers int
				if err := d.DB.QueryRow(`SELECT count(*) FROM read_batches`).Scan(&markers); err != nil || markers != 3 {
					t.Fatalf("rebuilt output markers=%d, want 3: %v", markers, err)
				}
				var parts int
				if err := d.DB.QueryRow(`SELECT count(*) FROM read_trace_exemplars`).Scan(&parts); err != nil || parts != 24 {
					t.Fatalf("rebuilt trace contributions=%d, want 24: %v", parts, err)
				}
				d.unpinParquet(pin)
				released = true
				if n, err := repo.CollectRetiredParquet(); err != nil || n != 24 {
					t.Fatalf("collected %d after reader finished, want 24: %v", n, err)
				}
			})
		}
	}
}
