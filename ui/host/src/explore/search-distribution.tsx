import { Stack, Text, useComputedColorScheme } from "@mantine/core";
import { useMemo } from "react";
import { seriesSlot, statusHex } from "../../../chart";
import { duration, exactTimestamp, formatTimeAxis } from "../../../format";
import { baseOption, chartAxisLabel, chartThemeFor, timeAxisLabels } from "../../../panels/compile";
import { toSeries } from "../../../panels/frame";
import type { Frame, PanelResult } from "../../../panels/types";
import { spanMs } from "../../../panels/units";
import { EChartCanvas } from "../dashboards/echart-canvas";
import { severityLabel } from "../dashboards/viz/row-panel";
import { statusLabel } from "../dashboards/viz/status-label";

const severities = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL", "—"];

function logVolume(result: PanelResult, dark: boolean) {
  if (result.status !== "ok" || !result.frame?.rows) return;
  const byLevel = new Map<string, Map<number, number>>();
  for (const series of toSeries(result.frame)) {
    // Fold spelling and numeric variants into the same severity.
    const level = severityLabel(series.name);
    const counts = byLevel.get(level) ?? new Map<number, number>();
    for (const [at, count] of series.points) counts.set(at, (counts.get(at) ?? 0) + (count ?? 0));
    byLevel.set(level, counts);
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
  const colors = [theme.muted, theme.text, status.info, status.warn, status.bad, status.bad, theme.muted];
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
        itemStyle: { color: colors[i], ...(level === "FATAL" ? { decal: { symbol: "rect", dashArrayX: [1, 0], dashArrayY: [2, 4] } } : {}) },
      }] : [];
    }),
  };
}

const durationBounds = [1, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

function traceHistogram(frame: Frame, dark: boolean) {
  const durations = frame.values[frame.columns.findIndex(column => column.name === "duration_ms")];
  if (!durations?.length) return;
  const counts = Array<number>(durationBounds.length + 1).fill(0);
  for (const ms of durations) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) continue;
    const bin = durationBounds.findIndex(bound => ms < bound);
    counts[bin === -1 ? durationBounds.length : bin]++;
  }
  let end = counts.length - 1;
  while (end >= 0 && counts[end] === 0) end--;
  if (end < 0) return;
  return {
    categories: counts.slice(0, end + 1).map((_, i) => i === 0 ? `Under ${duration(durationBounds[0])}`
      : i === durationBounds.length ? `${duration(durationBounds[i - 1])} and above`
      : `${duration(durationBounds[i - 1])} to <${duration(durationBounds[i])}`),
    format: (_label: string, i: number) => i === 0 ? `<${duration(durationBounds[0])}`
      : i === durationBounds.length ? `≥${duration(durationBounds[i - 1])}`
      : `<${duration(durationBounds[i])}`,
    interval: () => "auto",
    series: [{ type: "bar", name: "Traces", data: counts.slice(0, end + 1), itemStyle: { color: seriesSlot(0, dark) } }],
  };
}

export function SearchDistribution({ logs, result, volume }: { logs: boolean; result: PanelResult; volume?: PanelResult }) {
  const dark = useComputedColorScheme("light") === "dark";
  const model = useMemo(() => logs ? volume && logVolume(volume, dark) : result.frame && traceHistogram(result.frame, dark), [logs, volume, result.frame, dark]);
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
      series: model.series,
    };
  }, [dark, logs, model]);
  const option = useMemo(() => optionForSize({ width: 600 }), [optionForSize]);
  if (!model) return volume?.status === "error" || volume?.status === "invalid" ? <Text size="sm" c="dimmed">Log volume is unavailable. Run the search again to retry.</Text> : null;
  const label = logs ? "Log volume by severity" : "Duration of returned traces";
  return <Stack gap={4}>
    <Text component="h2" size="sm" fw={600}>{label}</Text>
    <EChartCanvas option={option} optionForSize={optionForSize} height={150} label={label} />
  </Stack>;
}
