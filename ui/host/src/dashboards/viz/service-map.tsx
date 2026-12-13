import { DataState } from "@labstack/ui";
import { healthMarkColor } from "../../../../chart";
import { HealthShape, StatusLegend } from "./health-pieces";
import { Group } from "@mantine/core";
import { Text, VisuallyHidden } from "@mantine/core";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { chartThemeFor } from "../../../../panels/compile";
import { analysisSummary } from "../../../../panels/analysis";
import { healthGlyph, serviceMapModel } from "../../../../panels/rollups";
import { formatValue } from "../../../../panels/units";
import { accent, fonts, typeScale } from "../../../../tokens";
import { plural } from "../../../../format";
import { textMeasurer } from "../measure-text";
import type { AnalysisProps } from "./analysis-chart";
import ServiceMapWorker from "./service-map.worker?worker&inline";
import { fitServiceMap, layoutServiceMapRaw, nodeMetrics, serviceCardLabels, serviceMapLineHeight, serviceMapStructure, type MapLayout } from "./service-map-layout";
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export type MapView = { canFit: boolean; overview: boolean; fit(): void };
const fittedView = { x: 0, y: 0, zoom: 1 };
const dependencyDescription = "Arrows point from caller to callee. Node errors count requests the service served; edge errors count calls that failed.";
const callOutcome = (calls: number, errorRate: number) => `${formatValue("count", calls)} calls · ${formatValue("percent", errorRate)} failed`;

export function ServiceMapViz({ panel, title = panel.title, result, dark, height, onSelect, onPoint, onMapView }: AnalysisProps & { onMapView?: (view: MapView) => void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 500, height: Math.max(40, height - 24) });
  const [measured, setMeasured] = useState(false);
  const [fontVersion, setFontVersion] = useState(0);
  // A new measurer per font load re-keys the structure memo below.
  const measureText = useMemo(() => textMeasurer(), [fontVersion]);
  useEffect(() => { const fonts = document.fonts, refresh = () => setFontVersion(v => v + 1); fonts?.addEventListener("loadingdone", refresh); return () => fonts?.removeEventListener("loadingdone", refresh); }, []);
  const [hover, setHover] = useState<string>(), [focused, setFocused] = useState<string>();
  const [view, setView] = useState(fittedView);
  const dragging = useRef<{ x: number; y: number; initial: typeof view; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const model = useMemo(() => serviceMapModel(result.frame!, result), [result.frame, result.from_ms, result.to_ms, result.fresh_to_ms]);
  const structure = useMemo(() => serviceMapStructure(model, measureText), [model, measureText]);
  const [cached, setCached] = useState<{ key: string; layout: MapLayout; model: typeof model }>();
  const [layoutError, setLayoutError] = useState<string>();
  const latest = useRef({ model, size, structure }); latest.current = { model, size, structure };
  useLayoutEffect(() => {
    if (!measured) return;
    const { model, size, structure } = latest.current;
    setLayoutError(undefined);
    if (model.nodes.length <= 60) { setCached({ key: structure.key, layout: layoutServiceMapRaw(model, size, structure.widths), model }); return; }
    let worker: Worker;
    try { worker = new ServiceMapWorker(); } catch { setLayoutError("Service layout unavailable"); return; }
    let active = true;
    worker.onmessage = (event: MessageEvent<MapLayout>) => { if (active) setCached({ key: structure.key, layout: event.data, model }); };
    worker.onerror = () => { if (active) setLayoutError("Service layout unavailable"); };
    try { worker.postMessage({ model, size: { width: size.width, height: size.height }, widths: structure.widths }); }
    catch { active = false; worker.terminate(); setLayoutError("Service layout unavailable"); return; }
    return () => { active = false; worker.terminate(); };
  }, [structure.key, measured]);
  const graph = useMemo(() => cached ? fitServiceMap(cached.layout, cached.key === structure.key ? model : cached.model, size) : { nodes: [], edges: [], scale: 1, compact:true, contentWidth: size.width, contentHeight: size.height, uncalledLabel: undefined,initialView:{x:0,y:0} }, [cached, model, size, structure.key]);
  const theme = chartThemeFor(dark), ring = accent[dark ? 4 : 7], id = useId().replaceAll(":", "");
  const active = hover ?? focused;
  const maxZoom = Math.max(12, 1 / graph.scale);
  const maxRate = Math.max(1e-9, ...model.edges.map(e => e.request_rate ?? e.calls));
  const textZoom = Math.max(1, view.zoom);
  const contentBounds = useMemo(() => {
    const points = graph.edges.flatMap(edge => edge.points);
    const xs = [...graph.nodes.flatMap(node => [node.x, node.x + node.width]), ...points.map(point => point.x)];
    const ys = [...graph.nodes.flatMap(node => [node.y, node.y + node.height]), ...points.map(point => point.y)];
    if (graph.uncalledLabel) {
      const labelWidth = measureText?.("No traced calls in this window", `${typeScale.small}px ${fonts.body}`) ?? 29 * typeScale.small * .6;
      xs.push((graph.contentWidth - labelWidth / textZoom) / 2, (graph.contentWidth + labelWidth / textZoom) / 2);
      ys.push(graph.uncalledLabel.y, graph.uncalledLabel.y + (typeScale.small * serviceMapLineHeight + 2) / textZoom);
    }
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  }, [graph, measureText, textZoom]);
  const overflowEdges = [
    contentBounds.left * view.zoom + view.x < 0 && "left",
    contentBounds.right * view.zoom + view.x > size.width && "right",
    contentBounds.top * view.zoom + view.y < 0 && "top",
    contentBounds.bottom * view.zoom + view.y > size.height && "bottom",
  ].filter((edge): edge is string => Boolean(edge));
  const overflow = overflowEdges.join(" ");
  const fittedX=graph.initialView.x,fittedY=graph.initialView.y;
  const readable = useCallback(() => setView({x:fittedX,y:fittedY,zoom:1}), [fittedX,fittedY]);
  const overview = view.zoom < 1;
  const needsOverview = graph.contentWidth > size.width || graph.contentHeight > size.height;
  const fit = useCallback(() => {
    if (overview || !needsOverview) { readable(); return; }
    const zoom = Math.min(size.width / graph.contentWidth, size.height / graph.contentHeight, 1);
    setView({ x: (size.width - graph.contentWidth * zoom) / 2, y: (size.height - graph.contentHeight * zoom) / 2, zoom });
  }, [overview, needsOverview, readable, size.width, size.height, graph.contentWidth, graph.contentHeight]);
  useLayoutEffect(() => {
    const element = viewport.current; if (!element) return;
    const measure = () => { const rect = element.getBoundingClientRect(); const width = element.clientWidth || rect.width, height = element.clientHeight || rect.height; if (width > 0 && height > 0) setSize(old => old.width === width && old.height === height ? old : { width, height }); };
    measure(); setMeasured(true); const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const fittedKey=useRef<string | undefined>(undefined);
  const previousFit=useRef(fittedView);
  useLayoutEffect(()=>{
    if(cached && (cached.key!==fittedKey.current || view.zoom===1 && view.x===previousFit.current.x && view.y===previousFit.current.y)) readable();
    fittedKey.current=cached?.key;previousFit.current={x:fittedX,y:fittedY,zoom:1};
  }, [cached,readable]);
  useEffect(() => { onMapView?.({ canFit: Boolean(overflow) || view.zoom !== 1 || view.x !== fittedX || view.y !== fittedY, overview, fit }); return () => onMapView?.({ canFit: false, overview: false, fit: () => undefined }); }, [onMapView, view, fit,fittedX,fittedY,overflow,overview]);
  useEffect(() => {
    const element = viewport.current; if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!cached || layoutError || event.deltaY === 0) return;
      event.preventDefault(); const rect = element.getBoundingClientRect(), x = event.clientX - rect.left, y = event.clientY - rect.top;
      setView(old => { const zoom = clamp(old.zoom * Math.exp(-event.deltaY * .002), 1, maxZoom); if (zoom === 1) return {x:fittedX,y:fittedY,zoom:1}; const ratio = zoom / old.zoom; return { zoom, x: x - (x - old.x) * ratio, y: y - (y - old.y) * ratio }; });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [maxZoom, Boolean(cached), layoutError,fittedX,fittedY]);
  const select = ({ namespace, service }: typeof model.nodes[number]) => {
    if (suppressClick.current) { suppressClick.current = false; return; }
    if (panel.click && onSelect) onSelect(panel.click.set_variable === "namespace" ? namespace : service);
    else onPoint?.(namespace ? { namespace, dimensions: { namespace, service } } : { dimensions: { service } });
  };
  return <div role="region" aria-label={`${title}: service dependency graph; ${analysisSummary({ ...panel, title }, result)}`} aria-describedby={`${id}-direction`} style={{ display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, minWidth: 0, width: "100%" }}>
    <div ref={viewport} {...(import.meta.env.DEV ? { "data-service-viewport": true, "data-map-overflow": overflow, "data-map-fade": overflow, "data-layout-scale": graph.scale, "data-card-mode":graph.compact?"compact":"full" } : {})} style={{ position: "relative", flex: "1 1 auto", minHeight: 0, overflow: "hidden", touchAction: "none", cursor: dragging.current ? "grabbing" : "grab" }} onMouseLeave={() => setHover(undefined)}
      onPointerDown={e => { if (e.button !== 0) return; suppressClick.current = false; dragging.current = { x: e.clientX, y: e.clientY, initial: view, moved: false }; }}
      onPointerMove={e => { const drag = dragging.current; if (!drag) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (Math.hypot(dx, dy) > 3) drag.moved = true; if (drag.moved) { e.currentTarget.setPointerCapture?.(e.pointerId); setView({ ...drag.initial, x: drag.initial.x + dx, y: drag.initial.y + dy }); } }}
      onPointerUp={() => { suppressClick.current = dragging.current?.moved ?? false; dragging.current = null; }} onPointerCancel={() => { dragging.current = null; suppressClick.current = false; }}>
      {(layoutError || !cached) && <DataState state={layoutError ? "error" : "loading"} loadingLabel="Laying out services…" rows={0} error={{ message: layoutError }} />}
      <div {...(import.meta.env.DEV ? { "data-service-content": true } : {})} style={{ position: "relative", width: graph.contentWidth, height: graph.contentHeight, transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, transformOrigin: "0 0" }}>
      <svg aria-hidden="true" width={graph.contentWidth} height={graph.contentHeight} viewBox={`0 0 ${graph.contentWidth} ${graph.contentHeight}`} style={{ position: "absolute", inset: 0 }}>
        <defs>{[theme.text, theme.status.warn, theme.status.bad].map((color, i) => <marker key={color} id={`${id}-arrow-${i}`} viewBox="0 0 16 16" refX={16} refY={8} markerWidth={16} markerHeight={16} orient="auto" markerUnits="userSpaceOnUse"><path d="M1 1 L14 8 L1 15 Z" fill={color} /></marker>)}</defs>
        <g>
          {graph.edges.map(e => <path key={e.id} {...(import.meta.env.DEV ? { "data-service-edge": true, "data-caller": e.caller, "data-callee": e.callee } : {})} d={e.path} fill="none" stroke={e.status ? theme.status[e.status] : theme.muted} strokeLinejoin="round" strokeWidth={1 + 3 * Math.log1p(e.request_rate ?? e.calls) / Math.log1p(maxRate)} opacity={active && e.caller !== active && e.callee !== active ? .25 : 1} markerEnd={`url(#${id}-arrow-${e.status === "bad" ? 2 : e.status === "warn" ? 1 : 0})`} style={{ pointerEvents: "stroke" }}><title>{`${e.caller} → ${e.callee}\n${callOutcome(e.calls, e.error_rate)}\n${e.edge_type} · ${formatValue("per_second", e.request_rate)} · ${formatValue("ms", e.average_ms)} average`}</title></path>)}
        </g>
        {!graph.compact && graph.edges.length <= 6 && graph.edges.map(edge => {
          // Parallel routes share label anchors. Their paths still have individual tooltips.
          if (graph.edges.some(other => other !== edge && other.caller === edge.caller && other.callee === edge.callee)) return null;
          const start = edge.points[0], end = edge.points.at(-1)!;
          if (start.y !== end.y || Math.abs(start.x - end.x) < 100) return null;
          const label = callOutcome(edge.calls, edge.error_rate);
          const width = measureText?.(label, `${typeScale.small}px ${fonts.body}`) ?? label.length * 7;
          const wrap = width + 8 > Math.abs(start.x - end.x);
          const x = (start.x + end.x) / 2;
          return <text key={edge.id} x={x} y={start.y - (wrap ? 23 : 10)} textAnchor="middle" fontSize={typeScale.small} fontFamily={fonts.body} fill={theme.text} pointerEvents="none">
            {wrap ? label.split(" · ").map((part, i) => <tspan key={part} x={x} dy={i ? 13 : 0}>{part}</tspan>) : label}
          </text>;
        })}
      </svg>
      <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
        {graph.uncalledLabel && <span {...(import.meta.env.DEV ? { "data-service-uncalled-label": true } : {})} style={
              // eslint-disable-next-line no-restricted-syntax -- Keep measured graph text and card spacing in sync with zoom.
              { position: "absolute", left: "50%", top: graph.uncalledLabel.y, transform: "translateX(-50%)", color: theme.muted, background: theme.surface, fontSize: typeScale.small / textZoom, lineHeight: serviceMapLineHeight, padding: `${1 / textZoom}px 0`, whiteSpace: "nowrap" }}>No traced calls in this window</span>}
        {graph.nodes.map(n => {
          const color = healthMarkColor(n.health, dark);
          const label = serviceCardLabels(n, { width: n.width / graph.scale, scale: graph.scale * textZoom, compact:graph.compact, measureText });
          return <button type="button" key={n.id} {...(import.meta.env.DEV ? { "data-service-node": n.id, "data-service-entry": n.entry } : {})} title={`${n.name} · ${n.health}\n${nodeMetrics(n)}`} onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(undefined)} onFocus={() => setFocused(n.id)} onBlur={() => setFocused(undefined)} onClick={() => select(n)} onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); suppressClick.current = false; select(n); } }}
            style={
              // eslint-disable-next-line no-restricted-syntax -- Keep measured graph text and card spacing in sync with zoom.
              { position: "absolute", left: n.x, top: n.y, width: n.width, height: n.height, display: "flex", flexDirection:"column", justifyContent:"center", gap: 3 / textZoom, boxSizing: "border-box", border: `${1 / textZoom}px solid ${n.health === "unhealthy" || n.health === "degraded" ? color : theme.border}`, borderRadius: 6, padding: `0 ${5 / textZoom}px`, background: theme.surface, color: theme.text, textAlign: "left", opacity: 1, outline: focused === n.id ? `2px solid ${ring}` : undefined, outlineOffset: -2, pointerEvents: "auto", cursor: "pointer", fontFamily: fonts.body }}>
            <span {...(import.meta.env.DEV ? { "data-service-text": true } : {})} style={
              // eslint-disable-next-line no-restricted-syntax -- Keep measured graph text and card spacing in sync with zoom.
              { display: "flex", alignItems: "center", gap: 4 / textZoom, width: "100%", minWidth: 0, fontSize: Math.max(typeScale.small / textZoom, 12 * graph.scale), lineHeight: serviceMapLineHeight, whiteSpace: "nowrap" }}>
              {n.health === "unknown" ? <HealthShape health={n.health} dark={dark} size="0.9em" />
                : <span aria-hidden="true" className="service-map-status-glyph" style={
                  // eslint-disable-next-line no-restricted-syntax -- This glyph shares the graph edge and node status colour.
                  { color }}>{healthGlyph[n.health]}</span>}
              <span {...(import.meta.env.DEV ? { "data-service-name": true } : {})} className="service-map-name">{label.name}</span>
              <VisuallyHidden component="span">, {n.health}</VisuallyHidden>
            </span>
            {!graph.compact && <span {...(import.meta.env.DEV ? { "data-service-text": true, "data-service-metric": true } : {})} style={
              // eslint-disable-next-line no-restricted-syntax -- Keep measured graph text and card spacing in sync with zoom.
              { width:"100%", fontSize:label.metricSize*graph.scale, lineHeight:serviceMapLineHeight, color: n.health === "unhealthy" ? color : theme.text, whiteSpace:"nowrap", fontVariantNumeric:"tabular-nums" }}>{label.metric}</span>}
          </button>;
        })}
      </div>
      </div>
      {overflowEdges.map(edge => <div key={edge} aria-hidden="true" style={{
        position: "absolute", pointerEvents: "none", zIndex: 1,
        ...(edge === "left" || edge === "right" ? { top: 0, bottom: 0, [edge]: 0, width: 24 } : { left: 0, right: 0, [edge]: 0, height: 24 }),
        // eslint-disable-next-line no-restricted-syntax -- The fade follows the measured edge of the graph viewport.
        background: `linear-gradient(to ${edge}, transparent, var(--mantine-color-body))`,
      }} />)}
    </div>
    <StatusLegend label="Service status legend" dark={dark} />
    <Group justify="space-between" gap="xs" mt={4} style={{ flexShrink: 0 }}>
      <Text c="dimmed" fz="xs">{model.nodes.length} services · {plural(model.edges.length, "route")}</Text>
      <Text id={`${id}-direction`} fz="xs">{dependencyDescription}</Text>
    </Group>
  </div>;
}
