import { displayLabel } from "./labels";
import { htmlTooltip } from "./escape";
import { chartTheme, seriesSlot, statusHex } from "../chart";
import { fonts } from "../tokens";
import { groupName, toCategories, toSeries } from "./frame";
import { hiddenSeriesNote, isOtherSeries, visibleSeries, wrappingLegend } from "./series";
import { statusFor } from "./thresholds";
import type { Frame, Panel, PanelResult } from "./types";
import { formatTimeAxis } from "../format";
import { formatAxis, formatValue, valueAxis, valueAxisTicks } from "./units";
import { lineStyle, markStyle, statusInk } from "./style";

export type ChartTheme = { dark: boolean; text: string; muted: string; grid: string; surface: string; border: string; status: { ok: string; warn: string; bad: string }; font: string; axisFont: string };

export function chartThemeFor(dark: boolean): ChartTheme {
  const base = chartTheme(dark);
  const status = statusHex(dark);
  // Library border is decorative; pointers and node edges need 3:1 ink.
  return { dark, text: base.text, muted: base.muted, grid: base.grid, surface: base.surface, border: base.muted, status: { ok: status.ok, warn: status.warn, bad: status.bad }, font: fonts.body, axisFont: fonts.mono };
}

type Option = Record<string, unknown>;

/** Pack labels vertically, in a lane to the right of the native plot. */
export function layoutEndLabels<T extends Option>(option: T, rect: {x?: number; width?: number; y: number; height: number}, project?: (seriesIndex: number, value: number[]) => number[]): T {
  if (!Array.isArray(option.series)) return option;
  const sourceSeries = option.series;
  const axes = (Array.isArray(option.yAxis) ? option.yAxis : [option.yAxis]) as {min?: number; max?: number; type?: string}[];
  const occupied: {y: number; half: number}[] = [];
  const series = sourceSeries.map((line: Record<string, unknown>, index: number) => {
    const endLabel = line.endLabel as {show?: boolean; lineHeight?: number} | undefined;
    if (!endLabel?.show || !Array.isArray(line.data)) return line;
    let last: number[] | undefined;
    for (const point of line.data) {
      if (Array.isArray(point) && typeof point[1] === "number" && Number.isFinite(point[1]) && (!last || point[0] > last[0])) last = point;
    }
    const axis = axes[Number(line.yAxisIndex ?? 0)];
    if (!last || !axis) return {...line, endLabel: {...endLabel, show: false}};
    const transform = axis.type === "log" ? Math.log : (value: number) => value;
    // Log axes infer their extents in ECharts; use positive data before the
    // native projection is available, rather than taking log(0).
    let lower = axis.min ?? Infinity, upper = axis.max ?? 0;
    if (axis.type === "log" && (axis.min === undefined || axis.max === undefined)) {
      for (const item of sourceSeries) if (Number(item.yAxisIndex ?? 0) === Number(line.yAxisIndex ?? 0) && Array.isArray(item.data)) {
        for (const point of item.data) if (Array.isArray(point) && typeof point[1] === "number" && Number.isFinite(point[1]) && point[1] > 0) {
          if (axis.min === undefined) lower = Math.min(lower, point[1]);
          if (axis.max === undefined) upper = Math.max(upper, point[1]);
        }
      }
    }
    if (!Number.isFinite(lower)) lower = 1;
    const min = transform(axis.type === "log" ? lower : axis.min ?? 0);
    const max = transform(axis.type === "log" ? Math.max(upper, lower * 1.01) : axis.max ?? 1);
    const native = project?.(index, last);
    const right = rect.x !== undefined && rect.width !== undefined ? rect.x + rect.width : undefined;
    if (right !== undefined && native && (!Number.isFinite(native[0]) || Math.abs(right - native[0]) > Math.max(16, (rect.width ?? 0) * Number(option.endLabelWindow ?? .05)))) {
      return {...line, endLabel: {...endLabel, show: false}};
    }
    const desired = native && Number.isFinite(native[1]) ? native[1] : rect.y + rect.height * (1 - (transform(last[1]) - min) / (max - min));
    const half = ((endLabel.lineHeight ?? 14) + 2) / 2;
    const candidates = [Math.max(rect.y, Math.min(rect.y + rect.height, desired)), ...occupied.flatMap(label => [label.y - label.half - half, label.y + label.half + half])];
    const y = candidates.filter(y => Number.isFinite(y) && y >= rect.y && y <= rect.y + rect.height && occupied.every(label => Math.abs(label.y - y) >= label.half + half)).sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired))[0];
    if (y === undefined) return {...line, endLabel: {...endLabel, show: false}};
    occupied.push({y, half});
    return {...line, labelLayout: right !== undefined ? {x: right + 6, y} : {dx: 0, dy: y - desired}};
  });
  return series.some(line => (line.endLabel as {show?: boolean} | undefined)?.show === false)
    ? showSeriesLegend(option) : {...option, series};
}

export function showSeriesLegend<T extends Option>(option: T): T {
  const legend = option.legend as {data?: string[]; show?: boolean};
  const show = Boolean(legend?.data && legend.data.length > 1);
  const grid = option.grid as {top: number};
  const series = (option.series as Record<string, unknown>[]).map(line => ({...line, endLabel: {show: false}}));
  const extra = show && !legend.show ? Number(option.legendTopIfShown ?? 22) - 12 : 0;
  const right = 16;
  const graphic = (option.graphic as {annotation?: boolean; top: number}[] | undefined)?.map(item =>
    item.annotation ? {...item, top: item.top + extra, right} : item);
  return {...option, legend: {...legend, show}, grid: {...grid, top: grid.top + extra, right}, series, ...(graphic ? {graphic} : {})};
}

const colorFor = (name: string, index: number, theme: ChartTheme) => (isOtherSeries(name) ? theme.muted : seriesSlot(index, theme.dark));

function chartSeries(frame: Frame, panel: Panel) {
  const series = toSeries(frame);
  if (!frame.columns.some(column => column.role === "dimension")) {
    for (const item of series) {
      item.name = displayLabel(frame.columns.find(c => c.name === item.name) ?? item.name, panel, { peers: frame.columns });
    }
  }
  return visibleSeries(series, panel);
}

function baseOption(theme: ChartTheme, unit?: string): Option {
  return {
    animationDuration: 200,
    textStyle: { fontFamily: theme.font, color: theme.muted, fontSize: 12 },
    grid: { left: 8, right: 16, top: 28, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      formatter: htmlTooltip(value => formatValue(unit, value)),
      confine: true,
      backgroundColor: theme.surface,
      borderColor: theme.border,
      textStyle: { color: theme.text, fontFamily: theme.font, fontSize: 12 },
      valueFormatter: (value: number) => formatValue(unit, value),
      axisPointer: { type: "line", lineStyle: { color: theme.border } },
    },
    aria: { enabled: true },
  };
}

export function timeAxisLabels(result: PanelResult, width: number) {
  const { from_ms: from, to_ms: to } = result;
  if (from === undefined || to === undefined || to <= from) return { formatter: formatTimeAxis, hideOverlap: true };
  const minute = 60_000, hour = 60 * minute, day = 24 * hour;
  const steps = [1_000, 5_000, 10_000, 15_000, 30_000, minute, 2 * minute, 5 * minute, 10 * minute, 15 * minute, 30 * minute, hour, 2 * hour, 3 * hour, 6 * hour, 12 * hour, day, 2 * day, 3 * day, 4 * day, 5 * day, 7 * day];
  const duration = to - from;
  const spacing = duration / Math.max(2, Math.floor(width / 95));
  const preferred = steps.find(step => step >= spacing) ?? Math.ceil(spacing / day) * day;
  const step = preferred > duration / 2 ? steps.filter(step => step <= duration / 2).at(-1) ?? preferred : preferred;
  const local = new Date(from);
  // Anchor to local clock boundaries. Day ticks use noon so their dates stay
  // distinct when an offset change moves the wall clock within the window.
  // Advance by elapsed time to preserve equal spacing on the plot.
  const anchor = local.setHours(step >= day ? 12 : 0, 0, 0, 0);
  const customValues: number[] = [];
  for (let tick = anchor + Math.ceil((from - anchor) / step) * step; tick <= to; tick += step) customValues.push(tick);
  if (!customValues.length) return { hideOverlap: true };
  return { customValues, hideOverlap: true, formatter: (value: number) => formatTimeAxis(value, step >= day ? "day" : step < minute && value % minute !== 0 ? "second" : undefined) };
}

function thresholdLines(panel: Panel, theme: ChartTheme, bounds: { min: number; max: number }, unit?: string) {
  return (panel.thresholds ?? []).map((t) => ({
    yAxis: t.value,
    // ECharts insideEnd* positions right-align at the horizontal line's end.
    // distance insets along x and offsets along y. Face into the plot at both
    // range boundaries so neither the label nor its halo can reach axis ticks.
    label: { formatter: `${t.label ?? t.status} ${formatAxis(unit ?? panel.unit)(t.value).replace(/(?<=\d)(ms|s|m|h)$/, " $1")}`, position: t.value <= (bounds.min + bounds.max) / 2 ? "insideEndTop" : "insideEndBottom", distance: 8, color: theme.muted, textBorderColor: theme.surface, textBorderWidth: 3, fontSize: 12 },
    lineStyle: { color: theme.status[t.status], type: [4, 3], width: 1 },
  }));
}

/** A time series: one line per series, the previous period dashed and
 *  recessive, thresholds as labelled lines, stacking only when asked (the
 *  server refuses to stack non-additive measures). */
export function timeseriesOption(panel: Panel, result: PanelResult, theme: ChartTheme, size: ChartSize = { width: 500, height: 248 }): Option {
  const visible = result.frame ? chartSeries(result.frame, panel) : { shown: [], hidden: 0 };
  const current = visible.shown;
  const unit = current[0]?.unit ?? panel.unit;
  const currentNames = new Set(current.map(s => s.name));
  const other = current.find(s => isOtherSeries(s.name));
  const previousSeries = result.previous && result.shift_ms !== undefined ? chartSeries(result.previous, panel).shown.flatMap(s => {
    if (isOtherSeries(s.name)) return other ? [s] : [];
    return currentNames.has(s.name) ? [s] : [];
  }) : [];
  const units = [...new Set([...current, ...previousSeries].map((s) => s.unit ?? panel.unit))];
  if (units.length === 0) units.push(panel.unit);
  const style = panel.options?.style ?? "line";
  const measure = (text: string) => size.measureText?.(text, `12px ${theme.font}`) ?? Array.from(text).length * 7.2;
  const eligible = current.length >= 2 && current.length <= 6 && !previousSeries.length && units.length === 1
    && visible.hidden === 0 && style !== "bars" && style !== "stacked"
    && size.height - 42 >= current.length * 16
    && current.every(s => s.points.some(([, value]) => value !== null));
  const endLabelWidth = eligible ? Math.ceil(Math.max(40, ...current.map(s => measure(s.name)))) + 4 : 0;
  const endWidth = endLabelWidth + 18;
  const direct = eligible && endWidth + 16 <= size.width * .36;
  const legendNames = panel.options?.legend === "hidden" ? [] : current.map(s => s.name);
  const legendLayout = wrappingLegend(legendNames, size.width, legendNames.length > 1, theme.muted, theme.font, size.measureText);
  const legendTop = direct ? 12 : legendLayout.top;
  const plotHeight = size.height - legendTop - (visible.hidden ? 24 : 8) - 22;
  const period = result.shift_ms;
  const bounds = units.map((axisUnit) => {
    const selected = [...current, ...previousSeries].filter(s => (s.unit ?? panel.unit) === axisUnit);
    const values = selected.flatMap(s => s.points.flatMap(([, v]) => v === null ? [] : [v]));
    if (style === "stacked") {
      const sums = new Map<number, { positive: number; negative: number }>();
      for (const s of current.filter(s => (s.unit ?? panel.unit) === axisUnit)) for (const [t, v] of s.points) {
        const sum = sums.get(t) ?? { positive: 0, negative: 0 }; if (v !== null) { if (v > 0) sum.positive += v; else sum.negative += v; } sums.set(t, sum);
      }
      values.push(...[...sums.values()].flatMap(s => [s.positive, s.negative]));
    }
    // Extents belong to data (including stacks and the previous period).
    // ECharts' markLineFilter draws thresholds only inside the resulting
    // native axis range, including log axes and later tick-density changes.
    return valueAxis(Math.min(0, ...values), Math.max(0, ...values), axisUnit, plotHeight);
  });
  // Coincident series would otherwise draw one solid stroke on top of another.
  // Offset their dash patterns so each series retains its own visible color.
  const coincident = new Map<string, number[]>();
  if (style !== "bars" && style !== "stacked") {
    current.forEach((series, index) => {
      const key = JSON.stringify(series.points.filter(([, value]) => value !== null));
      const group = coincident.get(key) ?? [];
      group.push(index);
      coincident.set(key, group);
    });
  }
  const dashes = new Map<number, {type: number[]; dashOffset: number}>();
  for (const group of coincident.values()) {
    if (group.length < 2) continue;
    group.forEach((index, position) => dashes.set(index, {type: [5, 5 * (group.length - 1)], dashOffset: position * 5}));
  }
  const lines = current.map((s, i) => {
    const color = colorFor(s.name, i, theme);
    return {
      name: s.name,
      interactive: true,
      yAxisIndex: units.indexOf(s.unit ?? panel.unit),
      tooltip: { valueFormatter: (value: number) => formatValue(s.unit ?? panel.unit, value) },
      type: style === "bars" || style === "stacked" ? "bar" : "line",
      data: s.points,
      endLabel: direct ? { show: true, formatter: (params: {seriesName: string}) => "{key|●} " + params.seriesName.replace(/[{}]/g, ""), rich: { key: { color, fontSize: 10 } }, color: theme.muted, fontFamily: theme.font, fontSize: 12, lineHeight: 14, padding: [1, 0], distance: 6, width: endLabelWidth + 10 } : undefined,
      animation: direct ? false : undefined,
      showSymbol: false,
      connectNulls: false,
      sampling: style === "bars" || style === "stacked" ? undefined : "lttb",
      stack: style === "stacked" ? "total" : undefined,
      areaStyle: style === "area" ? { opacity: 0.12 } : undefined,
      lineStyle: { width: 2, ...lineStyle(color,theme), ...dashes.get(i) },
      itemStyle: { ...markStyle(color,theme), borderRadius: style === "bars" || style === "stacked" ? [2, 2, 0, 0] : undefined },
      barMaxWidth: 12,
      emphasis: { focus: "series" },
      markLine: i === 0 && (panel.thresholds?.length ?? 0) > 0 ? { symbol: ["none", "none"], silent: true, data: thresholdLines(panel, theme, bounds[0], unit) } : undefined,
    };
  });
  const previous = period !== undefined ? previousSeries.map((s) => ({
    name: `${s.name} · previous`,
    interactive: false,
    yAxisIndex: units.indexOf(s.unit ?? panel.unit),
    tooltip: { valueFormatter: (value: number) => formatValue(s.unit ?? panel.unit, value) },
    type: "line",
    data: s.points.map(([t, v]) => [t + period, v]),
    showSymbol: false,
    silent: true,
    z: 1,
    lineStyle: { width: 1, type: "dashed", color: theme.muted },
    itemStyle: { color: theme.muted },
  })) : [];
  const axes = units.map((axisUnit, i) => ({ ...(panel.options?.scale === "log" ? { splitNumber: valueAxisTicks(plotHeight) } : bounds[i]), type: panel.options?.scale === "log" ? "log" : "value", position: i === 0 ? "left" : "right", offset: Math.max(0, i - 1) * 56, axisLine: { show: false }, splitLine: { show: i === 0, lineStyle: { color: theme.grid } }, axisLabel: { color: theme.muted, fontFamily: theme.axisFont, fontSize: 11, hideOverlap: true, formatter: formatAxis(axisUnit, panel.options?.scale === "log" ? undefined : bounds[i]) } }));
  return layoutEndLabels({
    ...baseOption(theme, unit),
    tooltip: { ...(baseOption(theme, unit).tooltip as object), formatter: htmlTooltip((value, name) => formatValue([...current, ...previousSeries].find(s => s.name === name || `${s.name} · previous` === name)?.unit ?? panel.unit, value), true) },
    legend: { ...legendLayout.option, show: !direct && legendLayout.option.show },
    legendTopIfShown: legendLayout.top,
    endLabelWindow: Math.max(.05, (bucketMs(result.interval) * 1.1) / Math.max(1, (result.to_ms ?? 0) - (result.from_ms ?? 0))),
    grid: { left: 8, right: 16 + (direct ? endWidth : 0) + Math.max(0, units.length - 2) * 56, top: legendTop, bottom: visible.hidden ? 24 : 8, containLabel: true },
    xAxis: { type: "time", min: result.from_ms, max: result.to_ms, axisLine: { lineStyle: { color: theme.grid } }, axisTick: { show: false }, splitLine: { show: false }, axisLabel: { color: theme.muted, fontFamily: theme.axisFont, fontSize: 11, ...timeAxisLabels(result, size.width - (direct ? endWidth : 0) - 64) } },
    yAxis: axes.length === 1 ? axes[0] : axes,
    series: [...lines, ...previous],
    graphic: hiddenSeriesNote(visible.hidden, theme.muted),
  }, {y: legendTop, height: plotHeight});
}

function bucketMs(interval?: string) {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(interval ?? "");
  return match ? Number(match[1]) * ({ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000}[match[2]] ?? 0) : 0;
}

/** Horizontal bars sorted by the server, value labels at the bar end. */
export function middleEllipsis(text: string, width: number, measure: (text: string) => number): string {
  if (measure(text) <= width) return text;
  const chars = Array.from(text);
  for (let n = chars.length - 1; n > 0; n--) {
    const prefix = Math.floor(n * .45), suffix = n - prefix;
    const label = chars.slice(0, prefix).join("") + "…" + chars.slice(-suffix).join("");
    if (measure(label) <= width) return label;
  }
  return "…";
}

export function barOption(panel: Panel, frame: Frame, theme: ChartTheme, size: ChartSize = { width: 500, height: 248 }): Option {
  const pivot = toCategories(frame);
  const qualified = pivot.qualified;
  if (qualified || frame.columns.filter(c => c.role === "dimension").length < 2) {
    for (const series of pivot.series) series.name = displayLabel(frame.columns.find(c => c.name === series.name) ?? series.name, panel, { peers: frame.columns });
  }
  const { shown: series, hidden } = visibleSeries(pivot.series, panel);
  const order = pivot.categories.map((_, row) => row);
  if (series.length === 1) {
    const values = series[0].values;
    for (let start = 0; start < order.length;) {
      let end = start + 1;
      while (end < order.length && values[end] === values[start]) end++;
      const tied = order.slice(start, end).sort((a, b) => pivot.categories[a].localeCompare(pivot.categories[b]));
      order.splice(start, end - start, ...tied);
      start = end;
    }
  }
  const displayedRows = order.filter(row => series.some(s => s.values[row] !== null));
  const categories = displayedRows.map(row => pivot.categories[row]);
  const dims = frame.columns.flatMap((column, index) => column.role === "dimension" ? [index] : []);
  const selections = new Map<string, { dimensions: Record<string, string>; from?: string; to?: string }>();
  for (let row = 0; row < frame.rows; row++) {
    const dimensions: Record<string, string> = {};
    let window: {from: string; to: string} | undefined;
    let groupIndex = 0;
    for (const index of dims) {
      const value = String(frame.values[index][row] ?? "");
      if (frame.periods && frame.columns[index].name === "period") window = frame.periods[value];
      else dimensions[panel.query?.by?.[groupIndex++] ?? frame.columns[index].name] = value;
    }
    selections.set(qualified ? String(row) : JSON.stringify(dims.map(index => String(frame.values[index][row] ?? ""))), { dimensions, ...window });
  }
  const unit = series[0]?.unit ?? panel.unit;
  const units = [...new Set(series.map((s) => s.unit ?? panel.unit))];
  if (units.length === 0) units.push(panel.unit);
  const multi = series.length > 1;
  const split = Boolean(frame.periods?.["Before deploy"] || frame.periods?.["Since deploy"]);
  const measure = (text: string) => size.measureText?.(text, `11px ${theme.axisFont}`) ?? Array.from(text).length * 6.6;
  // A few pixels over the widest label, so the chart's own measure does not cut a label that fits ours.
  const categoryWidth = Math.min(size.width * .4, Math.max(40, ...categories.map(c => measure(groupName(c)))) + 4);
  const legendLayout = wrappingLegend(series.map(s => groupName(s.name)), size.width, multi && panel.options?.legend !== "hidden", theme.text, theme.font, size.measureText);
  const axes = units.map((axisUnit, i) => { const values = series.filter(s => (s.unit ?? panel.unit) === axisUnit).flatMap(s => s.values.filter((v): v is number => v !== null)); const bounds = valueAxis(Math.min(0, ...values), Math.max(0, ...values), axisUnit, size.width - categoryWidth - 80); return { ...bounds, type: "value", position: i === 0 ? "bottom" : "top", offset: Math.max(0, i - 1) * 36, splitLine: { show: i === 0, lineStyle: { color: theme.grid } }, axisLabel: { color: theme.muted, fontFamily: theme.axisFont, fontSize: 11, formatter: formatAxis(axisUnit, bounds), hideOverlap: true } }; });
  return {
    ...baseOption(theme, unit),
    tooltip: { ...(baseOption(theme, unit).tooltip as object), formatter: htmlTooltip((value, name) => formatValue(series.find(s => groupName(s.name) === name)?.unit ?? panel.unit, value)), axisPointer: { type: "shadow" } },
    legend: legendLayout.option,
    grid: { left: 8, right: 56, top: (multi ? legendLayout.top : 8) + Math.max(0, units.length - 1) * 36, bottom: hidden ? 24 : 8, containLabel: true },
    yAxis: { type: "category", inverse: true, data: categories.map(groupName), splitLine: {show:false}, axisLine: { lineStyle: { color: theme.grid } }, axisTick: { show: false }, axisLabel: { color: theme.muted, fontFamily: theme.axisFont, fontSize: 11, width: categoryWidth, overflow: "truncate", formatter: (text: string) => middleEllipsis(text,categoryWidth,measure) } },
    xAxis: axes.length === 1 ? axes[0] : axes,
    series: series.map((s, i) => ({
      name: groupName(s.name),
      interactive: true,
      xAxisIndex: units.indexOf(s.unit ?? panel.unit),
      tooltip: { valueFormatter: (value: number) => formatValue(s.unit ?? panel.unit, value) },
      type: "bar",
      data: displayedRows.map(row => ({ value: s.values[row], selection: selections.get(qualified ? String(row) : JSON.stringify(dims.length > 1 ? [pivot.categories[row], s.name] : [pivot.categories[row]])) })),
      barMaxWidth: split && s.name === "Before deploy" ? 7 : Math.max(14, Math.min(32, (size.height - 52) / Math.max(1, categories.length) * .42)),
      barGap: "20%",
      itemStyle: { ...markStyle(split ? s.name === "Before deploy" ? theme.muted : seriesSlot(0,theme.dark) : colorFor(s.name, i, theme),theme), borderRadius: [0, 4, 4, 0] },
      label: { show: split ? s.name === "Since deploy" : !multi || i === 0, position: "right", color: theme.text, fontFamily: theme.font, fontSize: 12, formatter: ({ value }: { value: number }) => formatAxis(s.unit ?? panel.unit)(value) },
    })),
    graphic: hiddenSeriesNote(hidden, theme.muted),
  };
}

export type ChartSize = { width: number; height: number; measureText?: (text: string, font: string) => number };

export function gaugeOption(panel: Panel, value: number | null, theme: ChartTheme, unit = panel.unit as string | undefined, size: ChartSize = { width: 270, height: 40 }): Option {
  const min = panel.min ?? 0;
  const max = panel.max ?? 100;
  const trackWidth = Math.max(1, size.width - 8);
  const ratio = (number: number) => Math.max(0, Math.min(1, (number - min) / (max - min || 1)));
  const edges = [...new Set([0, ...(panel.thresholds ?? []).map(threshold => ratio(threshold.value)), 1])].sort((a, b) => a - b);
  const bands = edges.slice(1).flatMap((end, i) => {
    const start = edges[i];
    const status = statusFor(min + (start + end) * (max - min) / 2, panel.thresholds, panel.better);
    return status && status !== "ok" ? [{
      type: "rect", shape: { x: 4 + start * trackWidth, y: 8, width: (end - start) * trackWidth, height: 10,
        r: [start === 0 ? 5 : 0, end === 1 ? 5 : 0, end === 1 ? 5 : 0, start === 0 ? 5 : 0] },
      style: { fill: theme.status[status], opacity: .3 },
    }] : [];
  });
  const status = statusFor(value, panel.thresholds, panel.better);
  return {
    animation: false, series: [],
    graphic: [
      { id: "gauge-track", type: "rect", shape: { x: 4, y: 8, width: trackWidth, height: 10, r: 5 }, style: { fill: theme.grid } },
      ...bands,
      ...(value === null ? [] : [{ id: "gauge-fill", type: "rect", shape: { x: 4, y: 8, width: ratio(value) * trackWidth, height: 10, r: 5 }, style: { fill: status ? theme.status[status] : seriesSlot(0, theme.dark) } }, { id: "gauge-marker", type: "rect", shape: { x: 3 + ratio(value) * trackWidth, y: 5, width: 2, height: 16, r: 1 }, style: { fill: status ? statusInk(status, theme.dark) : theme.text } }]),
      { type: "text", left: 4, top: 22, style: { text: formatValue(unit, min), fill: theme.muted, fontSize: 11, fontFamily: theme.axisFont } },
      { type: "text", right: 4, top: 22, style: { text: formatValue(unit, max), fill: theme.muted, fontSize: 11, fontFamily: theme.axisFont } },
    ],
  };
}
