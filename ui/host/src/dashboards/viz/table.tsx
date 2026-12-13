import { shortTraceId, TraceIdCopy } from "../../trace-id-copy";
import { statusLabel } from "./status-label";
import { Notice, SortHeader, StatusBadge } from "@labstack/ui";
import { seriesSlot } from "../../../../chart";
import { Anchor, Box, Button, Group, NativeSelect, Table, Text, UnstyledButton, useComputedColorScheme } from "@mantine/core";
import { createSortedRowModel, rowSortingFeature, sortFn_alphanumeric, sortFn_basic, tableFeatures, useTable, type ColumnDef, type SortingState } from "@tanstack/react-table";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { displayLabel } from "../../../../panels/labels";
import { logConstants, rowModel } from "../../../../panels/rows";
import type { Selection, Cell, Column, Panel, PanelResult, Unit } from "../../../../panels/types";
import { statusFor } from "../../../../panels/thresholds";
import { Timestamp } from "../../timestamp";
import { formatLabel, formatValue } from "../../../../panels/units";

import { Sparkline } from "./stat";
import { columnDisplay, type ColumnFormat } from "../../../../panels/column-formats";
import { makeDrill } from "../drill-state";
import { drillHref } from "../search";
import { RowText } from "./cell-text";
import { statusInk } from "../../../../panels/style";

const features = tableFeatures({ rowSortingFeature, sortedRowModel: createSortedRowModel(), sortFns: { basic: sortFn_basic, alphanumeric: sortFn_alphanumeric } });

type Row = Cell[];

function statusSeverity(value: Cell, format: ColumnFormat, panel: Panel, better?: "lower" | "higher") {
  const {status, text} = columnDisplay(format, value, 0, panel, better);
  const word = text.toLowerCase();
  if (status === "bad" || word === "unhealthy" || word === "bad" || word.includes("error") || word === "fatal") return 4;
  if (word === "not reporting") return 3;
  if (status === "warn" || word === "warn" || word === "degraded") return 2;
  if (status === "ok" || word === "healthy" || word === "ok") return 1;
  return 0;
}

export type TableCellProps = { column: Column; value: Cell; row: Cell[]; rowIndex: number; columnIndex: number };

/** Logs and Traces pages render rows a page at a time, show a details row under an expanded log, and offer exclusions. */
export type RowControls = { page?: number; hiddenColumns?: readonly string[]; columnOrder?: readonly string[]; selected?: number; details?: (row: Record<string, Cell>) => ReactNode; exclude?: (field: "service" | "operation", value: string) => void; openTraceInOperation?: boolean };

/** Formats that print a number in its unit; the rest print the cell as it came. */
const unitFormats = new Set(["unit", "bar", "status", "sparkline"]);

function cellUnit(column: Column, panel: Panel, format?: ColumnFormat) {
  return format?.unit ?? column.unit ?? panel.unit ?? (/_bytes$/i.test(column.name) ? "bytes" : undefined);
}

/** Cells print each duration in its own unit (10m, 29.5s), so a duration
 *  column's header names none: "Max (ms)" above "10m" contradicts itself.
 *  A format that prints the raw value keeps the unit in the header. */
function columnHeader(column: Column, panel: Panel, inspect: boolean, peers: readonly Column[]): string {
  const label = displayLabel(column, panel, { peers });
  const format = inspect ? undefined : panel.options?.columns?.find(c => c.field === column.name);
  const unit = cellUnit(column, panel, format);
  const printed = !format || unitFormats.has(format.format);
  return printed && column.type === "number" && unit && unit !== "none" && unit !== "count" ? label.replace(/ \([^)]*\)$/, "") : label;
}

export function TableViz({ panel, result, onSelect, onPoint, onVariable, renderCell, traceLinks, foldConstants = true, inspect = false, controls }: { inspect?: boolean; foldConstants?: boolean; traceLinks?: "button"; panel: Panel; result: PanelResult; height?: number; onSelect?: (value: string) => void; onPoint?: (selection: Selection) => void; onVariable?: (name: string, value: string) => void; renderCell?: (props: TableCellProps) => ReactNode; controls?: RowControls }) {
  const dark=useComputedColorScheme("light")==="dark";
  const traceInteractive = Boolean(onPoint);
  const pointCallback = useRef(onPoint);
  const variableCallback = useRef(onVariable);
  pointCallback.current = onPoint;
  variableCallback.current = onVariable;
  const frame = result.frame!;
  const hidden = useMemo(() => {
    const names = new Set([...(controls?.hiddenColumns ?? []), ...(foldConstants && !inspect ? logConstants(panel, frame) : []).map(c => c.name)]);
    if (!inspect && frame.rows > 0) {
      frame.columns.forEach((column, index) => {
        if (frame.values[index]?.every(value => value == null)) names.add(column.name);
      });
    }
    return names;
  }, [panel, frame, foldConstants, inspect, controls?.hiddenColumns]);
  const [selected, setSelected] = useState<number | undefined>(controls?.selected);
  const [expanded,setExpanded] = useState<Set<number>>(new Set());
  const [shown,setShown] = useState(controls?.page ?? Infinity);
  useEffect(()=>{setSelected(controls?.selected);setExpanded(new Set());setShown(controls?.page ?? Infinity);},[frame,controls?.page,controls?.selected]);
  const expandable = (column: Column) => !inspect && (["body", "body_template"].includes(column.name) || panel.options?.columns?.some(c => c.field === column.name && c.format === "log_template"));
  const canExpand = frame.columns.some(expandable);
  const toggle = (index:number) => setExpanded(old=>{const next=new Set(old);if(next.has(index)) next.delete(index);else next.add(index);return next;});
  const model = useMemo(() => rowModel(panel, result), [panel, result]);
  const rows = useMemo<Row[]>(() => Array.from({ length: frame.rows }, (_, r) => frame.columns.map((_, c) => (typeof frame.values[c]?.[r] === "number" && !Number.isFinite(frame.values[c][r]) ? null : frame.values[c]?.[r] ?? null))), [frame]);
  const firstMeasure = frame.columns.findIndex((c) => c.role === "measure");
  const maxima = useMemo(() => frame.columns.map((c, i) => (c.role === "measure" ? Math.max(0, ...frame.values[i].filter((v): v is number => typeof v === "number" && Number.isFinite(v))) : 0)), [frame]);
  const columns = useMemo<ColumnDef<typeof features, Row>[]>(() => frame.columns.map<ColumnDef<typeof features, Row>>((column, index) => {
    const configured = inspect ? undefined : panel.options?.columns?.find(c => c.field === column.name);
    const format = configured && { ...configured, unit: cellUnit(column, panel, configured) as Unit | undefined };
    return {
    id: column.name,
    header: columnHeader(column, panel, inspect, frame.columns),
    accessorFn: (row) => row[index],
    cell: (info) => {
      const value = info.getValue() as Cell;
      const custom = renderCell?.({ column, value, row: info.row.original, rowIndex: info.row.index, columnIndex: index });
      if (custom !== undefined) return custom;
      if (format) {
        if (format.format === "unit" && index === firstMeasure && typeof value === "number") {
          const status = statusFor(value, panel.thresholds, panel.better ?? result.better);
          return <Text inherit ff="monospace" style={{color: status === "warn" || status === "bad" ? statusInk(status, dark) : undefined}}
            >{formatValue(format.unit, value)}</Text>;
        }
        if (format.format === "sparkline" && !panel.query && column.type !== "json") return <Text inherit c="dimmed" role="status">Sparkline requires an array column</Text>;
        const selection = { ...model.selection(model.rows[info.row.index]), trace_id: value === null ? undefined : String(value) };
        const target = format.format === "trace_link" ? makeDrill(panel, result, selection) : undefined;
        const traceHref = target && !traceLinks ? drillHref(window.location.href, target) : undefined;
        return <FormattedCell format={format} value={value} max={maxima[index]} panel={panel} better={result.better}
          trend={panel.query ? frame.trends?.[column.name]?.[info.row.index] ?? [] : undefined} traceHref={traceHref} traceButton={traceLinks === "button" && Boolean(target && selection.trace_id && traceInteractive)}
          onTrace={() => pointCallback.current?.(selection)} onService={(name, value) => variableCallback.current?.(name, value)} />;
      }
      if (column.type === "number" && typeof value === "number") {
        const unit = cellUnit(column, panel);
        const status = !inspect && index === firstMeasure ? statusFor(value, panel.thresholds, panel.better ?? result.better) : null;
        return <Box className="dashboard-table-measure">
          <Text inherit ff="monospace" style={{color:status === "warn" || status === "bad" ? statusInk(status,dark) : undefined}}>{formatValue(unit, value)}</Text>
          {!inspect && index === firstMeasure && maxima[index] > 0 && <Box w={56} h={6} bg={barTrack(dark)} style={{ borderRadius: 3, overflow: "hidden", flex: "none" }}><Box h="100%" w={`${(value / maxima[index]) * 100}%`} bg={seriesSlot(0, dark)} /></Box>}
        </Box>;
      }
      if (column.type === "time" && typeof value === "number") return <Timestamp value={value} cell inherit style={{ whiteSpace: "nowrap" }} />;
      const text = value === null ? "—" : String(value);
      if (!inspect && column.name === "trace_id") return <TraceIdCopy value={text}><Text inherit ff="monospace" title={text} data-trace-id={text}>{shortTraceId(text)}</Text></TraceIdCopy>;
      return <Text inherit className="dashboard-dimension-nowrap" style={panel.viz === "traces" ? { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } : undefined} title={text} ff={column.type === "json" || /(_id|^id)$/.test(column.name) ? "monospace" : undefined}>{text}</Text>;
    },
    sortFn: format?.format === "status"
      ? (left, right) => statusSeverity(left.original[index], format, panel, result.better) - statusSeverity(right.original[index], format, panel, result.better)
      : column.role === "measure" ? "basic" : "alphanumeric",
    sortDescFirst: format?.format === "status" ? true : undefined,
  };
  }).filter(c=>!hidden.has(c.id!)).sort((a,b)=> {
    const order = controls?.columnOrder ?? (!inspect && panel.viz === "log_patterns" ? ["severity", "body_template", "service", "count", "trend"] : undefined);
    if (!order) return 0;
    const position = (id: string) => { const index = order.indexOf(id); return index < 0 ? order.length : index; };
    return position(a.id!) - position(b.id!);
  }), [frame, panel, inspect, result, firstMeasure, maxima, renderCell, model,hidden,dark,traceLinks,traceInteractive,controls?.columnOrder]);
  const [sorting, setSorting] = useState<SortingState>([]);
  const table = useTable({ features, data: rows, columns, state: { sorting }, onSortingChange: setSorting });
  const firstDimension = panel.query?.by?.length ? frame.columns.findIndex(c => c.role === "dimension") : panel.query && frame.columns.some(c => c.name === "service") ? frame.columns.findIndex(c => c.name === "service") : frame.columns.findIndex(c => c.role === "dimension");
  const selectionFor = (index: number): Selection => {
    const row = model.rows[index];
    const selection = model.selection(row);
    if (!selection.trace_id) {
      const link = panel.options?.columns?.find(column => column.format === "trace_link" && typeof row[column.field] === "string" && row[column.field] !== "");
      if (link) selection.trace_id = String(row[link.field]);
    }
    return selection;
  };
  const rowInteractive = (index: number) => Boolean(onSelect || onPoint && (panel.click || panel.drill || selectionFor(index).trace_id));
  const activate = (index: number, original: Cell[]) => {
    if (!rowInteractive(index)) return;
    setSelected(index);
    onPoint?.(selectionFor(index));
    const value = firstDimension >= 0 ? String(original[firstDimension] ?? "") : undefined;
    if (value !== undefined) onSelect?.(value);
  };
  const logWidths:Record<string,number>={time:146,severity:90,service:120,trace_id:116,namespace:100};
  const fixedWidths=columns.flatMap(c=>logWidths[c.id!]? [logWidths[c.id!]]:[]);
  const traceWidths: Record<string, number> = { trace_id: 116, duration_ms: 124, status: 84 };
  const columnWidth = (name: string) => inspect ? undefined : panel.viz === "logs" ? logWidths[name]
    : panel.viz === "traces" ? (frame.columns.find(column => column.name === name)?.type === "time" ? 146 : traceWidths[name])
    : panel.viz === "log_patterns" ? ({ severity: 100, service: 140, count: 140, trend: 100 } as Record<string, number>)[name] : undefined;
  const minWidth=inspect ? undefined : panel.viz === "logs" && columns.some(c=>c.id==="body") ? fixedWidths.reduce((sum,n)=>sum+n,0)+Math.max(180,...fixedWidths) : panel.viz === "log_patterns" ? 660 : undefined;
  return <Box className="dashboard-table-box" data-viz={inspect ? "data" : panel.viz} data-single-column={columns.length === 1 || undefined}>
    {!inspect && panel.viz === "table" && columns.length > 0 && rows.length > 1 && <NativeSelect className="dashboard-table-phone-sort" size="xs" label="Sort by"
      value={sorting[0] ? JSON.stringify([sorting[0].id, sorting[0].desc]) : ""}
      onChange={event => {
        const value = event.currentTarget.value;
        if (!value) return setSorting([]);
        const [id, desc] = JSON.parse(value) as [string, boolean];
        setSorting([{id, desc}]);
      }}
      data={[{value: "", label: "Default order"}, ...columns.flatMap(column => {
        const type = frame.columns.find(field => field.name === column.id)?.type;
        const [descending, ascending] = column.sortDescFirst ? ["worst first", "best first"]
          : type === "number" ? ["highest first", "lowest first"]
          : type === "time" ? ["newest first", "oldest first"]
          : ["Z to A", "A to Z"];
        const choices = [
          {value: JSON.stringify([column.id, true]), label: `${column.header}, ${descending}`},
          {value: JSON.stringify([column.id, false]), label: `${column.header}, ${ascending}`},
        ];
        return ascending === "A to Z" ? choices.reverse() : choices;
      })]} />}

    <Table className="dashboard-table" stickyHeader highlightOnHover style={{minWidth, ...(panel.viz === "traces" ? { width: "100%", tableLayout: "auto" } : {}) }}>
      <colgroup>{columns.map(c=><col key={c.id} data-field={c.id} style={{width:columnWidth(c.id!)}} />)}</colgroup>
      <Table.Thead>
        {table.getHeaderGroups().map((group) => <Table.Tr key={group.id}>
          {group.headers.map((header) => {
            const measure = frame.columns.find(c=>c.name===header.column.id)?.type === "number";
            if (!inspect && panel.viz === "log_patterns" && header.column.id === "trend") {
              return <Table.Th key={header.id}><table.FlexRender header={header} /></Table.Th>;
            }
            const sorted = header.column.getIsSorted();
            return <SortHeader key={header.id} sorted={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : false} onSort={() => header.column.toggleSorting()} align={measure ? "end" : "start"} title={String(header.column.columnDef.header)}>
              <table.FlexRender header={header} />
            </SortHeader>;
          })}
        </Table.Tr>)}
      </Table.Thead>
      <Table.Tbody>
        {table.getRowModel().rows.slice(0, shown).map((row) => <Fragment key={row.id}><Table.Tr data-selected={selected === row.index || expanded.has(row.index) || undefined} data-row-expanded={expanded.has(row.index)} tabIndex={rowInteractive(row.index) || canExpand ? 0 : undefined} style={{ cursor: rowInteractive(row.index) || canExpand ? "pointer" : undefined }}
          onClick={event => { if ((event.target as Element).closest("a,button")) return; if(canExpand && (panel.viz === "logs" || !rowInteractive(row.index))) toggle(row.index); else activate(row.index, row.original); }}
          onKeyDown={event => { if ((!rowInteractive(row.index)&&!canExpand) || (event.target as Element).closest("a,button,time")) return; if (event.key === "Enter" || event.key === " ") { event.preventDefault(); if(canExpand && (panel.viz === "logs" || !rowInteractive(row.index))) toggle(row.index); else activate(row.index, row.original); } }}>
          {row.getAllCells().map(cell => {
            const column=frame.columns.find(c=>c.name===cell.column.id)!;
            const content = expandable(column) ? <div data-row-text style={{display:expanded.has(row.index)?"block":"-webkit-box",WebkitLineClamp:expanded.has(row.index)?undefined:1,WebkitBoxOrient:"vertical",maxHeight:expanded.has(row.index)?undefined:"1.5em",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"normal",overflowWrap:"anywhere"}}><table.FlexRender cell={cell}/></div> : <table.FlexRender cell={cell}/>;
            return <Table.Td key={cell.id} data-field={column.name} data-label={!inspect && panel.viz === "table" ? cell.column.columnDef.header as string : undefined} className={column.type === "number" ? "dashboard-table-number" : undefined} style={{ minWidth: columnWidth(column.name), ...(panel.viz === "traces" && column.type !== "time" && column.name !== "trace_id" ? { overflow: "hidden" } : {}) }}>
              {controls?.details && expandable(column) ? <UnstyledButton className="dashboard-log-body" style={{width:"100%", textAlign:"left"}} aria-expanded={expanded.has(row.index)} onClick={event => {event.stopPropagation(); toggle(row.index);}}>{content}</UnstyledButton> : content}
            </Table.Td>;
          })}
        </Table.Tr>
        {controls?.details && expanded.has(row.index) && <Table.Tr data-row-details><Table.Td colSpan={columns.length} style={{ whiteSpace: "normal" }}>
          {controls.details(Object.fromEntries(frame.columns.map((column, index) => [column.name, row.original[index]])))}
        </Table.Td></Table.Tr>}
        </Fragment>)}
      </Table.Tbody>
    </Table>
    {frame.rows > shown && <Group justify="space-between" py="xs" data-row-pager>
      <Text fz="xs" c="dimmed">Showing {shown.toLocaleString()} of {frame.rows.toLocaleString()} rows</Text>
      <Button size="compact-sm" variant="default" onClick={() => setShown(shown + (controls?.page ?? frame.rows))}>Show {Math.min(controls?.page ?? frame.rows, frame.rows - shown).toLocaleString()} more</Button>
    </Group>}
    {!inspect && (panel.options?.columns??[]).some(c=>!frame.columns.some(column=>column.name===c.field))&&<Notice tone="warning">Column formats unavailable: {(panel.options?.columns??[]).filter(c=>!frame.columns.some(column=>column.name===c.field)).map(c=>displayLabel(c.field, panel)).join(", ")}</Notice>}
  </Box>;
}

const barTrack = (dark: boolean) => `color-mix(in srgb, ${seriesSlot(0, dark)} 10%, transparent)`;

function FormattedCell({ format, value, max, panel, better, trend, traceHref, traceButton, onTrace, onService }: {
  format: ColumnFormat; value: Cell; max: number; panel: Panel; better?: "lower" | "higher"; trend?: (number | null)[];
  traceHref?: string; traceButton?: boolean; onTrace: () => void; onService: (name: string, value: string) => void;
}): ReactNode {
  const dark=useComputedColorScheme("light")==="dark";
  const display = columnDisplay(format, value, max, panel, better, trend);
  switch (display.kind) {
    case "unit": return <Text inherit ff="monospace">{display.text}</Text>;
    case "bar": return <Box className="dashboard-table-measure">
      <Text inherit ff="monospace" style={{whiteSpace:"nowrap"}}>{typeof value==="number" ? formatLabel(format.unit,value) : display.text}</Text>
      <Box w={64} h={6} bg={barTrack(dark)} style={{borderRadius:3,overflow:"hidden",flex:"none"}}><Box h={6} w={`${(display.fraction ?? 0) * 100}%`} bg={seriesSlot(0, dark)} /></Box>
    </Box>;
    case "status": {
      const severity = statusSeverity(value, format, panel, better);
      return <StatusBadge tone={severity >= 3 ? "danger" : severity === 2 ? "warning" : severity === 1 ? "success" : "neutral"}>{statusLabel(display.text)}</StatusBadge>;
    }
    case "sparkline": return display.unsupported
      ? <Text inherit c="dimmed" role="status">{display.unsupported}</Text>
      : <Box style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {(typeof value === "number" || value === null) && <Text inherit ff="monospace" style={{ flex: "none" }}>{display.text}</Text>}
        {display.points && display.points.filter(p => p !== null).length >= 2 ? <Sparkline points={display.points} height={21} /> : <Text c="dimmed">No trend</Text>}
      </Box>;
    case "trace_link": return <TraceIdCopy value={display.text}>{traceButton ? <Anchor component="button" type="button" ff="monospace" fz="inherit" title={display.text} onClick={event => { event.stopPropagation(); onTrace(); }}>{shortTraceId(display.text)}</Anchor> : traceHref ? <Anchor ff="monospace" fz="inherit" title={display.text} href={traceHref} onClick={event => {
      if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
        event.preventDefault(); event.stopPropagation(); onTrace();
      }
    }}>{shortTraceId(display.text)}</Anchor> : <Text inherit ff="monospace" title={display.text}>{shortTraceId(display.text)}</Text>}</TraceIdCopy>;
    case "service_link": return <Anchor fz="inherit" title={display.text} className="dashboard-dimension-nowrap" style={{display:"block",maxWidth:"100%"}} component="button" type="button" onClick={event => {
      event.stopPropagation();
      if (display.variable && value !== null) onService(display.variable, display.text);
    }}>{display.text}</Anchor>;
    case "log_template": return <RowText text={display.text} template />;
  }
}
