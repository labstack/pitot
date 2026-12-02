package metrics

import (
	runtimemetrics "runtime/metrics"
	"sync/atomic"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

// ReadAdmissionPath identifies the work that owns a slot. Dense indices let
// the scheduler maintain per-path counts without allocating under its lock.
type ReadAdmissionPath int

const (
	ReadPanel ReadAdmissionPath = iota
	ReadExemplars
	ReadTraceDetail
	ReadObservability
	ReadAnnotations
	ReadVariables
	ReadSchema
	ReadPathCount
)

func (p ReadAdmissionPath) String() string {
	switch p {
	case ReadPanel:
		return "panel"
	case ReadExemplars:
		return "exemplars"
	case ReadTraceDetail:
		return "trace_detail"
	case ReadObservability:
		return "observability"
	case ReadAnnotations:
		return "annotations"
	case ReadVariables:
		return "variables"
	case ReadSchema:
		return "schema"
	default:
		panic("unknown read admission path")
	}
}

type ReadAdmissionOutcome string

const (
	ReadAdmitted ReadAdmissionOutcome = "admitted"
	ReadRejected ReadAdmissionOutcome = "rejected"
	ReadTimeout  ReadAdmissionOutcome = "timeout"
	ReadCanceled ReadAdmissionOutcome = "canceled"
)

var (
	readAdmissionRequests = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "pitot_read_admission_requests_total",
		Help: "Read admission attempts by path and outcome",
	}, []string{"path", "status"})
	readAdmissionWait = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "pitot_read_admission_wait_seconds",
		Help:    "Time spent waiting for read admission by path and outcome",
		Buckets: []float64{.0001, .0005, .001, .005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 15},
	}, []string{"path", "status"})
)

func RecordReadAdmission(path ReadAdmissionPath, status ReadAdmissionOutcome, seconds float64) {
	switch status {
	case ReadAdmitted, ReadRejected, ReadTimeout, ReadCanceled:
	default:
		panic("unknown read admission outcome")
	}
	label := path.String()
	readAdmissionRequests.WithLabelValues(label, string(status)).Inc()
	readAdmissionWait.WithLabelValues(label, string(status)).Observe(seconds)
}

type ReadAdmissionStats struct {
	Queued, InUse    [ReadPathCount]int
	Shared, Reserved int
}

type DuckDBSaturation struct {
	Threads, ReadStatements, WriteInUse int
}

var admissionSource atomic.Pointer[func() ReadAdmissionStats]
var saturationSource atomic.Pointer[func() DuckDBSaturation]

func SetReadAdmissionSource(stats func() ReadAdmissionStats) func() {
	if stats == nil {
		return func() {}
	}
	admissionSource.Store(&stats)
	return func() { admissionSource.CompareAndSwap(&stats, nil) }
}

func SetDuckDBSaturationSource(stats func() DuckDBSaturation) func() {
	if stats == nil {
		return func() {}
	}
	saturationSource.Store(&stats)
	return func() { saturationSource.CompareAndSwap(&stats, nil) }
}

var (
	readQueueDepth     = prometheus.NewDesc("pitot_read_admission_queue_depth", "Callers currently waiting for a global read slot", []string{"path"}, nil)
	readInUse          = prometheus.NewDesc("pitot_read_admission_in_use", "Global read slots currently held", []string{"path"}, nil)
	readSlots          = prometheus.NewDesc("pitot_read_admission_slots", "Configured shared and reserved read slots", []string{"class"}, nil)
	duckThreads        = prometheus.NewDesc("pitot_duckdb_threads", "Effective DuckDB worker thread limit", nil, nil)
	duckReadStatements = prometheus.NewDesc("pitot_duckdb_read_statements_in_flight", "Read statements currently executing in DuckDB", nil, nil)
	duckWriteInUse     = prometheus.NewDesc("pitot_duckdb_write_pool_in_use", "DuckDB write connections currently in use", nil, nil)
	goRunnable         = prometheus.NewDesc("pitot_go_sched_runnable_goroutines", "Runnable goroutines waiting to execute", nil, nil)
	goRunnablePerCPU   = prometheus.NewDesc("pitot_go_sched_runnable_per_cpu", "Runnable goroutines per GOMAXPROCS", nil, nil)
	goNotInGo          = prometheus.NewDesc("pitot_go_sched_not_in_go_goroutines", "Goroutines executing outside Go", nil, nil)
)

type readSaturationCollector struct{}

func (readSaturationCollector) Describe(ch chan<- *prometheus.Desc) {
	for _, desc := range []*prometheus.Desc{readQueueDepth, readInUse, readSlots, duckThreads, duckReadStatements, duckWriteInUse, goRunnable, goRunnablePerCPU, goNotInGo} {
		ch <- desc
	}
}

func (readSaturationCollector) Collect(ch chan<- prometheus.Metric) {
	gauge := func(desc *prometheus.Desc, value float64, labels ...string) {
		ch <- prometheus.MustNewConstMetric(desc, prometheus.GaugeValue, value, labels...)
	}
	if source := admissionSource.Load(); source != nil {
		stats := (*source)()
		for path := range ReadPathCount {
			gauge(readQueueDepth, float64(stats.Queued[path]), path.String())
			gauge(readInUse, float64(stats.InUse[path]), path.String())
		}
		gauge(readSlots, float64(stats.Shared), "shared")
		gauge(readSlots, float64(stats.Reserved), "reserved")
	}
	if source := saturationSource.Load(); source != nil {
		stats := (*source)()
		gauge(duckThreads, float64(stats.Threads))
		gauge(duckReadStatements, float64(stats.ReadStatements))
		gauge(duckWriteInUse, float64(stats.WriteInUse))
	}
	samples := []runtimemetrics.Sample{
		{Name: "/sched/goroutines/runnable:goroutines"},
		{Name: "/sched/goroutines/not-in-go:goroutines"},
		{Name: "/sched/gomaxprocs:threads"},
	}
	runtimemetrics.Read(samples)
	if samples[0].Value.Kind() == runtimemetrics.KindUint64 {
		runnable := float64(samples[0].Value.Uint64())
		gauge(goRunnable, runnable)
		if samples[2].Value.Kind() == runtimemetrics.KindUint64 {
			gauge(goRunnablePerCPU, runnable/float64(max(1, samples[2].Value.Uint64())))
		}
	}
	if samples[1].Value.Kind() == runtimemetrics.KindUint64 {
		gauge(goNotInGo, float64(samples[1].Value.Uint64()))
	}
}
