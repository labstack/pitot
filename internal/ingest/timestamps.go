package ingest

import (
	"context"
	"slices"

	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"

	"github.com/labstack/pitot/internal/metrics"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
)

const timestampRejectionMessage = "client timestamp outside the accepted time range"

// Each export uses one receipt clock, including exports with multiple resources.
type timestampFilter struct {
	earliest, latest uint64
	expired, future  int64
}

func (s *Server) timestampFilter() timestampFilter {
	now := s.now()
	f := timestampFilter{latest: uint64(max(0, s.cfg.LatestEventTime(now).UnixNano()))}
	if cutoff, ok := s.cfg.RetentionCutoff(now); ok {
		f.earliest = uint64(max(0, cutoff))
	}
	return f
}

// Only the effective event time controls expiry. Every supplied timestamp
// must fit within the future bound before conversion to signed nanoseconds.
func (f *timestampFilter) reject(event, latestOther uint64) bool {
	if max(event, latestOther) > f.latest {
		f.future++
		return true
	}
	if event != 0 && event < f.earliest {
		f.expired++
		return true
	}
	return false
}

// A point's start can predate retention for a long-running cumulative series.
func (f *timestampFilter) rejectPoint(at, start uint64, exemplars []*metricspb.Exemplar) bool {
	return f.reject(at, max(start, latestTimestamp(exemplars)))
}

func latestTimestamp[T interface{ GetTimeUnixNano() uint64 }](items []T) uint64 {
	var latest uint64
	for _, item := range items {
		latest = max(latest, item.GetTimeUnixNano())
	}
	return latest
}

// Report permanent drops only after the accepted rows commit. A retryable
// failure still applies to the whole request.
func (s *Server) submitFiltered(ctx context.Context, batch telemetrystore.Batch, count int, signal string, times timestampFilter) (int64, error) {
	rejected := times.future + times.expired
	if rejected == 0 || rejected < int64(count) {
		// Conversion reserves space for the whole export. Release sparsely
		// populated arrays before the writer holds the survivors for commit.
		if rejected > int64(count)/2 {
			batch.Spans = slices.Clone(batch.Spans)
			batch.Logs = slices.Clone(batch.Logs)
			batch.Metrics = slices.Clone(batch.Metrics)
		}
		if err := s.submitter.Submit(ctx, batch); err != nil {
			return 0, ingestStatusError(err)
		}
	}
	if times.future > 0 {
		metrics.IngestRejectedRows.WithLabelValues(signal, "future").Add(float64(times.future))
	}
	if times.expired > 0 {
		metrics.IngestRejectedRows.WithLabelValues(signal, "expired").Add(float64(times.expired))
	}
	return rejected, nil
}
