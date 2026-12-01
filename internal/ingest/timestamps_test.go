package ingest

import (
	"context"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/config"
	"github.com/labstack/pitot/internal/metrics"
	httpserver "github.com/labstack/pitot/internal/server"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
	"github.com/prometheus/client_golang/prometheus/testutil"
	collectorlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collectormetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collectortrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/proto"
)

func TestTimestampFilterIncludesCutoffsAndAlwaysRejectsInfinity(t *testing.T) {
	now := time.Unix(300000, 123)
	s := NewServer(config.Config{RetentionDays: 1, IngestMaxFutureSkew: 5 * time.Minute}, nil)
	s.now = func() time.Time { return now }
	lo, hi := uint64(now.Add(-24*time.Hour).UnixNano()), uint64(now.Add(5*time.Minute).UnixNano())
	check := func(stamp uint64, wantExpired, wantFuture int64) {
		t.Helper()
		f := s.timestampFilter()
		rejected := f.reject(stamp, 0)
		if rejected != (wantExpired+wantFuture > 0) || f.expired != wantExpired || f.future != wantFuture {
			t.Errorf("timestamp %d: rejected=%t expired=%d future=%d", stamp, rejected, f.expired, f.future)
		}
	}
	check(0, 0, 0)
	check(lo-1, 1, 0)
	check(lo, 0, 0)
	check(hi, 0, 0)
	check(hi+1, 0, 1)
	s.cfg.IngestMaxFutureSkew = 0
	check(math.MaxInt64-1, 0, 0)
	for _, stamp := range []uint64{math.MaxInt64, 1 << 63, math.MaxUint64} {
		check(stamp, 0, 1)
	}
	s.cfg.RetentionDays = math.MaxInt
	s.cfg.IngestMaxFutureSkew = time.Duration(math.MaxInt64)
	check(1, 0, 0)
	check(math.MaxInt64-1, 0, 0)
}

func TestRetentionAppliesToEveryMetricPointType(t *testing.T) {
	_, _, points := conversionExports(1) // gauge, sum, explicit and exponential histogram, summary
	srv := NewServer(config.Config{RetentionDays: 1}, conversionSubmitter(func(context.Context, telemetrystore.Batch) error {
		t.Fatal("expired metric points reached storage")
		return nil
	}))
	at := points.ResourceMetrics[0].ScopeMetrics[0].Metrics[0].GetGauge().DataPoints[0].TimeUnixNano
	srv.now = func() time.Time { return time.Unix(0, int64(at)).Add(24*time.Hour + time.Nanosecond) }
	resp, err := srv.exportMetrics(t.Context(), points)
	if err != nil || resp.GetPartialSuccess().GetRejectedDataPoints() != 5 {
		t.Fatalf("expired points: %v, %v", resp, err)
	}
}

func TestRetryableCommitFailureDoesNotAcknowledgeTimestampDrops(t *testing.T) {
	want := errors.New("storage unavailable")
	srv := NewServer(config.Config{}, conversionSubmitter(func(context.Context, telemetrystore.Batch) error { return want }))
	req := testTraceRequest()
	scope := req.ResourceSpans[0].ScopeSpans[0]
	scope.Spans = append(scope.Spans, &tracepb.Span{EndTimeUnixNano: math.MaxUint64})
	counter := metrics.IngestRejectedRows.WithLabelValues("spans", "future")
	before := testutil.ToFloat64(counter)
	resp, err := srv.exportTraces(t.Context(), req)
	if !errors.Is(err, want) || resp != nil || testutil.ToFloat64(counter) != before {
		t.Fatalf("failed commit: response %v, error %v, counted drops %v", resp, err, testutil.ToFloat64(counter)-before)
	}
}

func TestOTLPReportsTimestampDropsAfterSubmittingOnlyAcceptedRows(t *testing.T) {
	f := newHTTPIngestFixture(t, true)
	submitted := make(chan telemetrystore.Batch, 1)
	cfg := config.Config{RetentionDays: 1, IngestMaxFutureSkew: time.Minute}
	srv := NewServer(cfg, conversionSubmitter(func(_ context.Context, b telemetrystore.Batch) error {
		submitted <- b
		return nil
	}))
	now := time.Unix(300000, 0)
	srv.now = func() time.Time { return now }
	handler := NewHTTPHandler(srv, f.store)
	g := grpc.NewServer(GRPCServerOptions(f.store)...)
	RegisterOTLP(g, srv)
	defer g.Stop()
	ts := httptest.NewUnstartedServer(nil)
	ts.Config = httpserver.New("", http.NotFoundHandler(), handler, g)
	ts.Start()
	defer ts.Close()
	conn, err := grpc.NewClient(ts.Listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+f.token)

	for _, allRejected := range []bool{false, true} {
		at := uint64(now.UnixNano())
		mode := "mixed"
		wantExpired := int64(1)
		if allRejected {
			at = 1
			mode = "all rejected"
			wantExpired++
		}
		traces := testTraceRequest()
		traces.ResourceSpans[0].ScopeSpans[0].Spans = []*tracepb.Span{
			{StartTimeUnixNano: at}, {StartTimeUnixNano: 1}, {EndTimeUnixNano: uint64(now.Add(time.Hour).UnixNano())},
			{Events: []*tracepb.Span_Event{{TimeUnixNano: math.MaxInt64}}},
		}
		logs := testLogsRequest()
		logs.ResourceLogs[0].ScopeLogs[0].LogRecords = []*logspb.LogRecord{
			{TimeUnixNano: at, ObservedTimeUnixNano: 1}, {ObservedTimeUnixNano: 1},
			{TimeUnixNano: math.MaxUint64}, {TimeUnixNano: at, ObservedTimeUnixNano: 1 << 63},
		}
		points := testMetricsRequest()
		points.ResourceMetrics[0].ScopeMetrics[0].Metrics[0].Data = &metricspb.Metric_Sum{Sum: &metricspb.Sum{
			AggregationTemporality: metricspb.AggregationTemporality_AGGREGATION_TEMPORALITY_CUMULATIVE,
			DataPoints: []*metricspb.NumberDataPoint{
				{TimeUnixNano: at, StartTimeUnixNano: 1, Value: &metricspb.NumberDataPoint_AsInt{AsInt: 3}},
				{TimeUnixNano: 1}, {StartTimeUnixNano: math.MaxInt64},
				{Exemplars: []*metricspb.Exemplar{{TimeUnixNano: math.MaxUint64}}},
			},
		}}
		total := wantExpired + 2
		for _, tc := range []struct {
			signal, path, method string
			req, want            proto.Message
		}{
			{"spans", "/v1/traces", collectortrace.TraceService_Export_FullMethodName, traces,
				&collectortrace.ExportTraceServiceResponse{PartialSuccess: &collectortrace.ExportTracePartialSuccess{RejectedSpans: total, ErrorMessage: timestampRejectionMessage}}},
			{"logs", "/v1/logs", collectorlogs.LogsService_Export_FullMethodName, logs,
				&collectorlogs.ExportLogsServiceResponse{PartialSuccess: &collectorlogs.ExportLogsPartialSuccess{RejectedLogRecords: total, ErrorMessage: timestampRejectionMessage}}},
			{"metrics", "/v1/metrics", collectormetrics.MetricsService_Export_FullMethodName, points,
				&collectormetrics.ExportMetricsServiceResponse{PartialSuccess: &collectormetrics.ExportMetricsPartialSuccess{RejectedDataPoints: total, ErrorMessage: timestampRejectionMessage}}},
		} {
			for _, transport := range []string{"HTTP", "gRPC"} {
				t.Run(tc.signal+"/"+mode+"/"+transport, func(t *testing.T) {
					expired := metrics.IngestRejectedRows.WithLabelValues(tc.signal, "expired")
					future := metrics.IngestRejectedRows.WithLabelValues(tc.signal, "future")
					beforeExpired, beforeFuture := testutil.ToFloat64(expired), testutil.ToFloat64(future)
					resp := tc.want.ProtoReflect().New().Interface()
					if transport == "HTTP" {
						assertOTLPHTTPSuccess(t, handler, tc.path, tc.req, f.token, resp)
					} else if err := conn.Invoke(ctx, tc.method, tc.req, resp); err != nil {
						t.Fatal(err)
					}
					if !proto.Equal(resp, tc.want) {
						t.Errorf("response %v, want %v", resp, tc.want)
					}
					if testutil.ToFloat64(expired)-beforeExpired != float64(wantExpired) || testutil.ToFloat64(future)-beforeFuture != 2 {
						t.Error("rejection counters disagree with the timestamps in the export")
					}
					select {
					case batch := <-submitted:
						if allRejected {
							t.Fatal("fully rejected export submitted a batch")
						}
						if cap(batch.Spans)+cap(batch.Logs)+cap(batch.Metrics) >= 4 {
							t.Fatal("sparse batch retained space for rejected rows")
						}
						switch tc.signal {
						case "spans":
							if len(batch.Spans) != 1 || batch.Spans[0].StartUnixNanos != int64(at) {
								t.Fatalf("submitted spans: %+v", batch.Spans)
							}
						case "logs":
							if len(batch.Logs) != 1 || batch.Logs[0].TimeUnixNanos != int64(at) {
								t.Fatalf("submitted logs: %+v", batch.Logs)
							}
						case "metrics":
							if len(batch.Metrics) != 1 || batch.Metrics[0].TimeUnixNanos != int64(at) || batch.Metrics[0].StartTimeUnixNanos != 1 {
								t.Fatalf("submitted metrics: %+v", batch.Metrics)
							}
						}
					default:
						if !allRejected {
							t.Fatal("mixed export did not submit valid row")
						}
					}
				})
			}
		}
	}
}
