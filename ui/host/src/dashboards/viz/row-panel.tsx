import { shortTraceId, TraceIdCopy } from "../../trace-id-copy";
import { statusLabel } from "./status-label";
import { StatusBadge } from "@labstack/ui";
import { ActionIcon, Anchor, Group, Text, UnstyledButton } from "@mantine/core";
import { formatTimestamp } from "../../../../format";
import { MinusCircle } from "@phosphor-icons/react";
import { iconSize } from "../../icons";
import { useCallback, useMemo, type CSSProperties } from "react";
import { makeDrill } from "../drill-state";
import { drillHref } from "../search";
import { rowModel } from "../../../../panels/rows";
import type { AnalysisProps } from "./analysis-chart";
import { TableViz, type TableCellProps } from "./table";
import { RowText } from "./cell-text";
import { seriesSlot } from "../../../../chart";
import { plural } from "../../../../format";

const traceIdStyle: CSSProperties = { display: "block", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const traceStatuses: Record<string, string> = { STATUS_CODE_ERROR: "Error", STATUS_CODE_OK: "OK", STATUS_CODE_UNSET: "Unset" };

const serviceStyle: CSSProperties = { display: "block", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
export function severityLabel(value: unknown): string {
  const raw = String(value ?? "").trim().toUpperCase().replace(/^SEVERITY_NUMBER_/, "");
  if (raw === "CRITICAL") return "FATAL";
  if (raw === "WARNING") return "WARN";
  const numeric = Number(raw);
  if (/^\d+$/.test(raw) && numeric >= 1 && numeric <= 24) return ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"][Math.floor((numeric - 1) / 4)];
  return raw.match(/^(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)[2-4]?$/)?.[1] ?? "—";
}

export function LogSeverity({ value }: { value: unknown }) {
  const label = severityLabel(value);
  const tone = label === "ERROR" || label === "FATAL" ? "danger" : label === "WARN" ? "warning" : label === "INFO" ? "info" : "neutral";
  return <span title={String(value ?? "UNSPECIFIED")}><StatusBadge tone={tone}>{statusLabel(label)}</StatusBadge></span>;
}

export function RowPanel(props: AnalysisProps) {
  const model = useMemo(() => rowModel(props.panel, props.result), [props.panel, props.result]);
  const patternEvents = model.rows.reduce((total, row) => total + (typeof row.count === "number" && Number.isFinite(row.count) && row.count >= 0 ? row.count : 0), 0);
  const cell = useCallback(({ column, value, rowIndex }: TableCellProps) => {
    const selection = model.selection(model.rows[rowIndex]);
    const name = column.name;
    if (name === "trace_id" && value) {
      const target = makeDrill(props.panel, props.result, selection);
      if (!target) return <TraceIdCopy value={String(value)}><Text inherit ff="monospace" style={traceIdStyle} title={String(value)} data-trace-id={String(value)}>{shortTraceId(String(value))}</Text></TraceIdCopy>;
      if (props.traceLinks === "button") return <TraceIdCopy value={String(value)}><Anchor component="button" type="button" fz="inherit" style={traceIdStyle} title={String(value)} data-trace-id={String(value)} ff="monospace" onClick={event => {
        event.stopPropagation(); props.onPoint?.(selection);
      }}>{shortTraceId(String(value))}</Anchor></TraceIdCopy>;
      const href = drillHref(window.location.href, target);
      return <TraceIdCopy value={String(value)}><Anchor fz="inherit" style={traceIdStyle} title={String(value)} data-trace-id={String(value)} ff="monospace" href={href} onClick={event => {
        if (props.onPoint && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
          event.preventDefault(); event.stopPropagation(); props.onPoint(selection);
        }
      }}>{shortTraceId(String(value))}</Anchor></TraceIdCopy>;
    }
    const { onPoint } = props;
    if (name === "operation" && props.controls?.openTraceInOperation && selection.trace_id && onPoint) {
      const operation = String(value ?? "");
      return <UnstyledButton type="button" className="dashboard-dimension-nowrap" style={serviceStyle} title={operation || undefined}
        aria-label={`Open trace ${shortTraceId(selection.trace_id)}${operation ? `, ${operation}` : ""}`} onClick={() => onPoint(selection)}>{operation || "Open trace"}</UnstyledButton>;
    }
    const exclude = props.controls?.exclude;
    if (exclude && props.panel.viz === "traces" && (name === "service" || name === "operation") && value) {
      const text = String(value);
      return <Group gap={2} wrap="nowrap" className="dashboard-dimension-nowrap">
        <Text inherit style={{ ...serviceStyle, minWidth: 0 }} title={text}>{text}</Text>
        <ActionIcon className="dashboard-table-row-action" size="sm" variant="subtle" color="gray" aria-label={`Exclude ${name} ${text}`} title={`Exclude ${name} ${text}`} style={{ flex: "none" }} onClick={event => { event.stopPropagation(); exclude(name, text); }}><MinusCircle size={iconSize.inline} /></ActionIcon>
      </Group>;
    }
    if (name === "service" && value) return props.onSelect
      ? <Anchor fz="inherit" component="button" type="button" className="dashboard-dimension-nowrap" style={serviceStyle} title={String(value)} onClick={() => props.onSelect?.(String(value))}>{String(value)}</Anchor>
      : <Text inherit className="dashboard-dimension-nowrap" style={serviceStyle} title={String(value)}>{String(value)}</Text>;
    if (name === "severity") return <LogSeverity value={value} />;
    if (name === "health" || name === "status") {
      const bad = String(value).includes("ERROR") || value === "FATAL" || value === "CRITICAL" || value === "unhealthy";
      const warn = value === "degraded" || String(value).startsWith("WARN");
      const label = name === "status" ? traceStatuses[String(value)] ?? String(value ?? "Unknown") : String(value ?? "Unknown");
      return <span title={String(value ?? "UNSPECIFIED")} style={{ display: "flex", alignItems: "center", minHeight: "1lh" }}><StatusBadge tone={bad ? "danger" : warn ? "warning" : label === "OK" ? "success" : "neutral"}>{statusLabel(label)}</StatusBadge></span>;
    }
    if (name === "body" || name === "body_template") return <RowText text={String(value ?? "")} template={name === "body_template"} highlight={props.panel.options?.highlight} />;
    if (name === "trend") {
      let counts: (number | null)[] = [];
      try {
        const parsed: unknown = JSON.parse(String(value));
        if (Array.isArray(parsed)) counts = parsed.map(n => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null);
      } catch { /* Invalid trends render an empty sparkline. */ }
      const max = counts.reduce<number>((max, n) => Math.max(max, n ?? 0), 1);
      const timing = props.result.frame?.trend;
      const points = counts.flatMap((n, index) => {
        if (n === null) return [];
        const time = timing ? timing.start_ms + index * timing.step_ms : NaN;
        const date = new Date(time);
        return [{ x: index * 100 / Math.max(counts.length - 1, 1), y: 23 - n / max * 22, label: Number.isFinite(date.getTime()) ? `${formatTimestamp(date)}: ${n}` : String(n) }];
      });
      return <svg role="img" aria-label="Pattern count trend" width={100} height={21} viewBox="0 0 100 24" style={{ display: "block" }}>
        {points.length>1 && <path data-pattern-area d={`M${points[0].x},24 ${points.map(({x,y})=>`L${x},${y}`).join(" ")} L${points.at(-1)!.x},24 Z`} fill={seriesSlot(0,props.dark)} opacity={.18}/>}
        <polyline fill="none" stroke={seriesSlot(0,props.dark)} strokeWidth={1.5} points={points.map(({ x, y }) => `${x},${y}`).join(" ")} />
        {points.map(({ x, y, label }, index) => <circle key={index} cx={x} cy={y} r={1.5} fill={seriesSlot(0,props.dark)}><title>{label}</title></circle>)}
      </svg>;
    }
    return undefined;
  }, [props.panel, props.result, props.onSelect, props.onPoint, props.dark, props.traceLinks, props.controls, model]);
  return <div role="region" aria-label={`${props.title ?? props.panel.title}: ${model.rows.length} rows`}>
    <TableViz foldConstants={props.foldConstants} traceLinks={props.traceLinks} controls={props.controls} panel={props.panel} result={props.result} height={props.height} renderCell={cell} onPoint={props.onPoint} />
    {props.panel.viz === "log_patterns" && <Text data-pattern-summary c="dimmed" fz="xs" style={{marginTop:8,flexShrink:0}}>
      {plural(model.rows.length, "pattern")} · {patternEvents.toLocaleString()} {patternEvents === 1 ? "event" : "events"} in the window{props.result.frame?.truncated ? " (shown)" : ""}
    </Text>}
  </div>;
}
