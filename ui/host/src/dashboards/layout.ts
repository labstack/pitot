import { useEffect, useState } from "react";
import { verticalCompactor, type Layout } from "react-grid-layout";
import type { Panel } from "../../../panels/types";
const rowHeight = 40;
export const margin = 12;
export const pixels = (rows: number) => rows * rowHeight + (rows - 1) * margin;
// The grid item includes its bottom gap. Stored grid coordinates still use
// the server's 52px stride and are independent of this rendering precision.
export const gridUnit = 4;
export const unitsPerRow = (rowHeight + margin) / gridUnit;
export const gridPixels = (units: number) => units * gridUnit - margin;
const maxRows = 40;
export const phonePanelQuery = "(width < 480px)";
// Mirrors the height tables in internal/dashboard/layout.go.
const heightRows = { s: 3, m: 6, l: 10 };
const minimumRows: Partial<Record<Panel["viz"], number>> = { stat: 4 };
export const defaultRows = (panel: Panel) => Math.max(minimumRows[panel.viz] ?? 0, heightRows[panel.height ?? (panel.viz === "service_map" ? "l" : panel.viz === "stat" ? "s" : "m")]);
/** The window's inner height, kept current across resizes. */
export function useWindowHeight() {
  const [height, setHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const resize = () => setHeight(window.innerHeight);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  return height;
}
const compactPanels = new Set<Panel["viz"]>(["stat", "gauge", "health", "text"]);
const contentSized = new Set<Panel["viz"]>([...compactPanels, "table", "logs", "traces", "log_patterns"]);

export const usesContentHeight = (panel: Panel) => contentSized.has(panel.viz) && (panel.grid ? Boolean(panel.grid.auto_height) : !panel.height);

export const contentRows = (height: number, limit = maxRows * unitsPerRow) => Math.min(limit, Math.max(unitsPerRow, Math.ceil((height + margin) / gridUnit)));

export const savedLayout = (layout: Layout) => verticalCompactor.compact(layout.map(item => ({
  ...item, y: Math.round(item.y / unitsPerRow), h: Math.ceil(item.h / unitsPerRow),
})), 12);

export const fragmentPanelHeight = (panel: Panel) => usesContentHeight(panel) ? undefined
  : Math.max(panel.viz === "service_map" ? 460 : 0, pixels(panel.grid?.h ?? defaultRows(panel)));

export function fullscreenPanelHeight(panel: Panel, height: number) {
  return compactPanels.has(panel.viz) ? undefined : Math.max(40, height);
}
