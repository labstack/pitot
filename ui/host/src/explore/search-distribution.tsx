import { Text, useComputedColorScheme } from "@mantine/core";
import { useMemo } from "react";
import { seriesSlot, statusHex, logSeverityNeutrals } from "../../../chart";
import { exactTimestamp, formatTimeAxis } from "../../../format";
import { baseOption, chartAxisLabel, chartThemeFor, timeAxisLabels } from "../../../panels/compile";
import { toSeries } from "../../../panels/frame";
import type { Frame, PanelResult } from "../../../panels/types";
import { spanMs } from "../../../panels/units";
import { EChartCanvas } from "../dashboards/echart-canvas";
import { severityLabel } from "../dashboards/viz/row-panel";
import { statusLabel } from "../dashboards/viz/status-label";

const severities = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL", "—"];

function logVolume(results: PanelResult[], dark: boolean) {
  const result = results.find(item => item.status === "ok" && item.frame?.rows);
  if (!result) return;
  const byLevel = new Map<string, Map<number, number>>();
  for (const item of results) {
    if (item.status !== "ok" || !item.frame) continue;
    for (const series of toSeries(item.frame)) {
      if (!series.points.some(([, count]) => count && count > 0)) continue;
      const level = severityLabel(series.name);
      byLevel.set(level, new Map(series.points.map(([at, count]) => [at, count ?? 0])));
    }
  }
  const populated = [...new Set([...byLevel.values()].flatMap(counts => [...counts.keys()]))].sort((a, b) => a - b);
  if (!populated.length) return;
  const step = spanMs(result.interval);
  const last = populated.at(-1)!;
  const first = populated[0];
  const from = step ? first - Math.max(0, Math.ceil((first - (result.from_ms ?? first)) / step)) * step : first;
  const to = Math.max(last, (result.to_ms ?? last) - 1);
  const times = step && (to - from) / step < 1000
    ? Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step)
    : populated;
  const status = statusHex(dark);
  const theme = chartThemeFor(dark);
  const neutrals = dark ? [theme.muted, theme.muted, theme.muted] : logSeverityNeutrals;
  const colors = [neutrals[0], neutrals[1], status.info, status.warn, status.bad, status.bad, neutrals[2]];
  return {
    categories: times.map(time => exactTimestamp(time)),
    format: (_label: string, i: number) => formatTimeAxis(times[i], step && step >= 86_400_000 ? "day" : undefined),
    interval: (width: number) => {
      const labels = timeAxisLabels({ ...result, from_ms: from, to_ms: to }, width);
      const minimum = Math.max(1, Math.ceil(times.length / (labels.customValues?.length || Math.max(2, Math.floor(width / 95)))));
      return (index: number) => index % minimum === 0;
    },
    series: severities.flatMap((level, i) => {
      const counts = byLevel.get(level);
      return counts ? [{
        type: "bar", name: level === "—" ? "Unspecified" : statusLabel(level),
        stack: "severity", data: times.map(time => counts.get(time) ?? 0),
        itemStyle: { color: colors[i], opacity: dark ? level === "TRACE" ? 0.66 : level === "—" ? 0.46 : 1 : 1, ...(level === "FATAL" ? { decal: { symbol: "rect", dashArrayX: [1, 0], dashArrayY: [2, 4] } } : {}) },
      }] : [];
    }),
  };
}

function histogramRange(low: number, high: number | null, compact: boolean) {
  const seconds = compact && low >= 1000;
  const start = seconds ? Math.round(low / 1000) : low;
  const unit = seconds ? "s" : "ms";
  if (high === null) return `${start} ${unit} and above`;
  if (compact && !seconds && high >= 1000) return `${start} ms–${Math.round(high / 1000)} s`;
  return `${start}–${seconds ? Math.round(high / 1000) : high} ${unit}`;
}

function traceHistogram(frame: Frame, dark: boolean) {
  const column = (name: string) => frame.values[frame.columns.findIndex(item => item.name === name)] ?? [];
  const lower = column("bucket_lower"), upper = column("bucket_upper"), count = column("count");
  const buckets = new Map<number, { high: number | null; count: number }>();
  lower.forEach((low, i) => {
    if (typeof low === "number" && typeof count[i] === "number" && count[i] > 0) {
      buckets.set(low, { high: typeof upper[i] === "number" ? upper[i] : null, count: count[i] });
    }
  });
  if (!buckets.size) return;
  // Fill only the missing bins between the server's first and last populated bins.
  const first = Math.min(...buckets.keys()), last = Math.max(...buckets.keys());
  const categories: string[] = [], labels: string[] = [], counts: number[] = [];
  for (let low = first; low <= last;) {
    const bucket = buckets.get(low);
    const high = bucket ? bucket.high : low === 0 ? 1 : low * 2;
    categories.push(histogramRange(low, high, false));
    labels.push(histogramRange(low, high, true));
    counts.push(bucket?.count ?? 0);
    if (high === null || high <= low) break;
    low = high;
  }
  return {
    categories,
    format: (_label: string, i: number) => labels[i],
    interval: () => "auto",
    series: [{ type: "bar", name: "Traces", data: counts, itemStyle: { color: seriesSlot(0, dark) } }],
  };
}

export function SearchDistribution({ logs, results }: { logs: boolean; results: PanelResult[] }) {
  const dark = useComputedColorScheme("light") === "dark";
  const histogram = results[0]?.status === "ok" ? results[0].frame : undefined;
  const failed = results.some(result => result.status === "error" || result.status === "invalid");
  const model = useMemo(() => failed ? undefined : logs ? logVolume(results, dark) : histogram && traceHistogram(histogram, dark), [logs, results, histogram, dark, failed]);
  const optionForSize = useMemo(() => ({ width }: { width: number }) => {
    if (!model) return {};
    const theme = chartThemeFor(dark);
    const base = baseOption(theme, "count");
    const axisLabel = chartAxisLabel(theme);
    const axis = { axisLine: { show: false }, axisTick: { show: false } };
    const legend = logs && model.series.length > 1;
    return {
      ...base,
      grid: { left: 2, right: 12, top: legend ? (width < 450 ? 44 : 30) : 10, bottom: 4, containLabel: true },
      legend: { show: legend, top: 0, left: 0, itemWidth: 10, itemHeight: 8, textStyle: { color: theme.text } },
      xAxis: { ...axis, type: "category", data: model.categories, axisLabel: { ...axisLabel, formatter: model.format, interval: model.interval(width) } },
      yAxis: { ...axis, type: "value", minInterval: 1, splitNumber: 3, axisLabel, splitLine: { lineStyle: { color: theme.grid } } },
      series: model.series.map(series => ({ ...series, ...(!logs ? { barCategoryGap: "0%" } : {}) })),
    };
  }, [dark, logs, model]);
  const option = useMemo(() => optionForSize({ width: 600 }), [optionForSize]);
  if (!model) return failed ? <Text size="sm" c="dimmed">The chart is unavailable. Run the search again to retry.</Text> : null;
  const label = logs ? "Log volume by severity" : "Trace duration";
  return <EChartCanvas option={option} optionForSize={optionForSize} height={150} label={label} keyboard={{}} />;
}
