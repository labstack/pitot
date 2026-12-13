import { CaretDown, CaretRight, WarningCircle } from "@phosphor-icons/react";
import { ActionIcon, Box, Table, Text } from "@mantine/core";
import { useMemo, useState } from "react";
import type { TraceSpan } from "../../../../contracts";
import { seriesSlot, statusHex } from "../../../../chart";
import { criticalPathSegments } from "./critical-path";
import { spanStarts } from "./span-timing";
import { duration } from "../../../../format";
import { TimeRuler } from "./time-ruler";
import { iconSize } from "../../icons";

/** Parents before their children, siblings by start time. A span whose parent
 *  is not in the trace is a root; spans caught in a parent cycle follow, flat. */
function spanTree(spans: TraceSpan[], start: Map<TraceSpan, number>) {
  const ids = new Set(spans.map(span => span.span_id));
  const byStart = (a: TraceSpan, b: TraceSpan) => start.get(a)! - start.get(b)!;
  const children = new Map<string, TraceSpan[]>();
  const roots: TraceSpan[] = [];
  for (const span of spans) {
    const parent = span.parent_span_id;
    if (parent && parent !== span.span_id && ids.has(parent)) { const list = children.get(parent); if (list) list.push(span); else children.set(parent, [span]); }
    else roots.push(span);
  }
  const out: { span: TraceSpan; depth: number; parent: boolean }[] = [];
  const seen = new Set<TraceSpan>();
  // An explicit stack: a deep trace must not exhaust the call stack.
  const stack = roots.sort(byStart).reverse().map(span => ({ span, depth: 0 }));
  const walk = () => {
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next.span)) continue;
      const descendants = (children.get(next.span.span_id) ?? []).filter(child => !seen.has(child));
      seen.add(next.span);
      out.push({ ...next, parent: descendants.length > 0 });
      for (const child of descendants.sort(byStart).reverse()) stack.push({ span: child, depth: next.depth + 1 });
    }
  };
  walk();
  for (const span of spans) if (!seen.has(span)) { stack.push({ span, depth: 0 }); walk(); }
  return out;
}

/** Every span of the trace in one scrolling list, indented by depth. */
export function Waterfall({ spans, dark, onSpan, selected, showCriticalPath = true }: { spans: TraceSpan[]; dark: boolean; onSpan?: (span: TraceSpan) => void; selected?: string; showCriticalPath?: boolean }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const critical = useMemo(() => {
    const bySpan = new Map<string, ReturnType<typeof criticalPathSegments>>();
    for (const segment of criticalPathSegments(spans)) {
      const list = bySpan.get(segment.span_id);
      if (list) list.push(segment); else bySpan.set(segment.span_id, [segment]);
    }
    return bySpan;
  }, [spans]);
  const rows = useMemo(() => {
    const starts = spanStarts(spans);
    const total = spans.reduce((end, span) => Math.max(end, starts.get(span)! + span.duration_ms), 1);
    const services = [...new Set(spans.map(span => span.service))];
    return spanTree(spans, starts).map(({ span, depth, parent }) => {
      const offset = (starts.get(span)! / total) * 100;
      const color = seriesSlot(services.indexOf(span.service), dark);
      return { span, depth, parent, offset, total, width: Math.min(Math.max((span.duration_ms / total) * 100, 0.6), 100 - offset), color, failed: span.status === "STATUS_CODE_ERROR" };
    });
  }, [spans, dark]);
  let hiddenDepth = Infinity;
  const visible = rows.filter(({ span, depth }) => {
    if (depth > hiddenDepth) return false;
    hiddenDepth = collapsed.has(span.span_id) ? depth : Infinity;
    return true;
  });
  const total = rows[0]?.total ?? 0;
  const highlightPath = showCriticalPath && critical.size > 0;
  return <Box data-waterfall>
    <Table className="dashboard-table" highlightOnHover={Boolean(onSpan)} layout="fixed" stickyHeader>
      <colgroup><col style={{ width: "42%" }} /><col /><col style={{ width: 76 }} /></colgroup>
      <Table.Thead>
        <Table.Tr><Table.Th>Operation</Table.Th><Table.Th aria-label="Timeline"><TimeRuler total={total} /></Table.Th><Table.Th ta="right">Duration</Table.Th></Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {visible.map(({ span, depth, parent, offset, width, color, failed }) => {
          const expanded = !collapsed.has(span.span_id);
          const fill = failed ? statusHex(dark).bad : color;
          const segments = highlightPath ? critical.get(span.span_id) ?? [] : [];
          const share = segments.reduce((sum, segment) => sum + segment.end - segment.start, 0);
          const criticalLabel = segments.length ? ` · on critical path · ${duration(share)} (${(share / span.duration_ms * 100).toFixed(1)}% of span)` : "";
          const label = `${span.service} · ${span.operation} · ${duration(span.duration_ms)}${criticalLabel}`;
          return <Table.Tr key={span.span_id} data-depth={depth} data-selected={span.span_id === selected || undefined} aria-selected={onSpan ? span.span_id === selected : undefined}
            tabIndex={onSpan ? 0 : undefined} onClick={onSpan ? () => onSpan(span) : undefined}
            onKeyDown={onSpan ? event => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onSpan(span); } } : undefined}
            style={{ cursor: onSpan ? "pointer" : undefined }}>
            <Table.Td title={label}>
              <Box className="waterfall-operation" style={{ "--span-depth": Math.min(depth, 16), "--span-color": color } as React.CSSProperties}>
                {parent ? <ActionIcon size={20} className="waterfall-toggle" variant="subtle" color="gray" aria-expanded={expanded} aria-label={`${expanded ? "Collapse" : "Expand"} ${span.operation}`} onClick={event => {
                  event.stopPropagation();
                  setCollapsed(previous => {
                    const next = new Set(previous);
                    if (expanded) next.add(span.span_id); else next.delete(span.span_id);
                    return next;
                  });
                }}>{expanded ? <CaretDown /> : <CaretRight />}</ActionIcon> : <span className="waterfall-toggle" aria-hidden="true" />}
                <span className="waterfall-status">{failed && <WarningCircle size={iconSize.inline} aria-label="Error" color="var(--mantine-color-bad-text)" />}</span>
                <Text inherit truncate>{span.operation}</Text>
                <Text inherit c="dimmed" truncate>{span.service}</Text>
              </Box>
            </Table.Td>
            <Table.Td>
              <Box pos="relative" h={14} bg="var(--mantine-color-default-hover)" role="img" title={label}
                aria-label={`${span.operation} on ${span.service} took ${duration(span.duration_ms)}${criticalLabel}`} style={{ borderRadius: "var(--mantine-radius-sm)" }}>
                <Box pos="absolute" left={`${offset}%`} w={`${width}%`} h="100%" bg={fill} style={{ opacity: highlightPath ? 0.55 : undefined, borderRadius: "var(--mantine-radius-sm)", minWidth: 3 }} />
                {segments.map((segment, i) => <Box key={i} data-critical-path-segment={span.span_id} aria-hidden="true"
                  pos="absolute" left={`${segment.start / total * 100}%`} w={`${(segment.end - segment.start) / total * 100}%`} top={0} className="waterfall-critical-segment"
                  style={{ height: "100%", "--span-fill": fill } as React.CSSProperties} />)}
              </Box>
            </Table.Td>
            <Table.Td ta="right"><Text size="sm" ff="monospace">{duration(span.duration_ms)}</Text></Table.Td>
          </Table.Tr>;
        })}
      </Table.Tbody>
    </Table>
  </Box>;
}
