import { DataState, Notice, toast } from "@labstack/ui";
import { Box, Button, Group, Modal, Text, Tooltip } from "@mantine/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Responsive, verticalCompactor, type Layout } from "react-grid-layout";
import type { DashboardSpec, DashboardTime, Panel, PanelResult, Selection, VarValue } from "../../../panels/types";
import type { AnnotationsResponse } from "../../../panels/annotations";
import { ApiError, dashboardKey, patchDashboard, replaceDashboard, type DashboardRecord } from "./api";
import { canClearVariable, interpolate } from "../../../panels/variables";
import { panelHandlers } from "./panel-handlers";
import { PanelCard } from "./panel-card";
import { PanelFullscreen } from "./panel-fullscreen";
import { explainPrompt, fixPrompt, panelContext, type ExplainContext } from "./explain";
import { writeClipboard } from "../copy";
import type { TurnOptions } from "../app-context";

import { gridUnit, unitsPerRow, gridPixels, margin, defaultRows, contentRows, savedLayout, usesContentHeight, fullscreenPanelHeight, useWindowHeight } from "./layout";

const PanelEditor = lazy(() => import("./panel-editor"));

export type GridProps = {
  dashboardId: string; version: number; spec: DashboardSpec; vars: Record<string, VarValue>; results: Map<string, PanelResult>; fetching: boolean; editing: boolean; view?: string;
  fetchingIds?: string[]; staleAt?: Map<string, number>; time?: DashboardTime; onEditExit?(): void;
  toolbar?(editActions: ReactNode): ReactNode;
  annotations?: AnnotationsResponse;
  canManage?: boolean; agentAvailable: boolean; onOpenChat(prompt?: string, options?: TurnOptions): void; onVariable(name: string, value: VarValue): void; onView(view?: string): void; onVisible(ids: string[]): void;
  onRetry?(panelId: string): void;
  onPoint?(panel: Panel, selection: Selection): void; onZoom?(from: number, to: number): void;
  zoomed?: boolean; onZoomReset?(): void; onWiden?(): void; onRangePending?(id: string, pending: boolean): void;
  shortcutScope?: string; onShortcuts?(): void; overlayOpen?: boolean; returnViewFocus?(panel?: string): HTMLElement | undefined;
};

const layoutOf = (spec: DashboardSpec) => spec.panels.map((p) => ({
  i: p.id, x: p.grid?.x ?? 0, y: (p.grid?.y ?? 0) * unitsPerRow, w: p.grid?.w ?? 6, h: (p.grid?.h ?? defaultRows(p)) * unitsPerRow,
  minH: unitsPerRow, maxH: 40 * unitsPerRow,
}));

let panelIdCounter = 0;
function newPanelId(panels: Panel[]): string {
  let id: string;
  do {
    id = `p_${Date.now().toString(36)}_${(++panelIdCounter).toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  } while (panels.some((panel) => panel.id === id));
  return id;
}

export function PanelGrid({ dashboardId, version, spec, vars, results, fetching, annotations, fetchingIds = [], staleAt = new Map(), time = spec.time, onEditExit, editing, view, agentAvailable, canManage = false, onOpenChat, onVariable, onRetry, onPoint, onZoom, onZoomReset, onWiden, zoomed, onView, onVisible, onRangePending, shortcutScope, onShortcuts, overlayOpen, returnViewFocus, toolbar }: GridProps) {
  const client = useQueryClient();
  // Capture the authored spec and base version when editing starts, so a
  // background refresh cannot silently rebase a draft over another edit.
  // An undefined panel adds one.
  const [panelEdit, setPanelEdit] = useState<{ panel?: Panel; spec: DashboardSpec; version: number }>();
  const [draft, setDraft] = useState<Layout>();
  const [resized, setResized] = useState<Set<string>>(new Set());
  useEffect(() => { setDraft(undefined); setResized(new Set()); }, [spec, editing]);
  const baseline = useMemo(() => layoutOf(spec), [spec]);
  const [width, setWidth] = useState(0);
  const breakpoint = width >= 1100 ? "lg" : width >= 800 ? "md" : "sm";
  const contentPanels = useMemo(() => new Set(spec.panels.filter(usesContentHeight).map(p => p.id)), [spec]);
  const [measuredRows, setMeasuredRows] = useState(() => new Map<string, number>());
  const [stackedRows, setStackedRows] = useState(() => new Map<string, number>());
  const measure = useMemo(() => new Map(spec.panels.map(panel => [panel.id, (height: number, stacked: boolean) => {
    if (!Number.isFinite(height) || height <= 0) return;
    const rows = contentRows(height, stacked ? Infinity : undefined);
    setStackedRows(previous => {
      if (stacked) return previous.get(panel.id) === rows ? previous : new Map(previous).set(panel.id, rows);
      if (!previous.has(panel.id)) return previous;
      const next = new Map(previous);
      next.delete(panel.id);
      return next;
    });
    if (!stacked) setMeasuredRows(previous => previous.get(panel.id) === rows ? previous : new Map(previous).set(panel.id, rows));
  }])), [spec]);
  const clearableVariables = useMemo(() => spec.variables?.filter(canClearVariable).map(v => v.name), [spec.variables]);
  const windowHeight = useWindowHeight();
  const [copyFeedback, setCopyFeedback] = useState<string>();
  const container = useRef<HTMLDivElement>(null);
  const menus = useRef(new Map<string, HTMLButtonElement>());
  const fullscreenMenu = useRef<HTMLButtonElement>(null);
  const editReturnFocus = useRef<HTMLButtonElement | null>(null);
  const closePanelEdit = () => {
    const id = panelEdit?.panel?.id;
    setPanelEdit(undefined);
    requestAnimationFrame(() => (editReturnFocus.current?.isConnected ? editReturnFocus.current : menus.current.get(id ?? ""))?.focus());
  };
  const focusedPanel = useRef<string | undefined>(view);
  if (view) focusedPanel.current = view;
  const gridReady = width > 0;
  const canEdit = editing && breakpoint === "lg";
  // WidthProvider starts at 1280px and renders before its first observer
  // delivery (even with measureBeforeMount). Observe the stable container,
  // and never lay out panels at a guessed or hidden-container width.
  useLayoutEffect(() => {
    if (!container.current) return;
    setWidth(Math.max(0, Math.round(container.current.getBoundingClientRect().width)));
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(0, Math.round(entry.contentRect.width)));
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const visibleCallback = useRef(onVisible);
  visibleCallback.current = onVisible;

  useEffect(() => {
    if (!gridReady || !container.current || typeof IntersectionObserver === "undefined") return;
    const seen = new Set<string>(spec.panels.map((p) => p.id));
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.panel;
        if (!id) continue;
        if (entry.isIntersecting) seen.add(id); else seen.delete(id);
      }
      if (view && spec.panels.some((panel) => panel.id === view)) seen.add(view);
      visibleCallback.current([...seen]);
    }, { rootMargin: "200px" });
    container.current.querySelectorAll(".react-grid-item[data-panel]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [spec, view, gridReady]);

  // A fixed health panel needs at least its intrinsic height. Like stacked
  // tables, this extra space is a rendering adjustment, independent of the
  // authored layout and of the heights of other panels in its row.
  const independentRows = useMemo(() => {
    const rows = new Map(stackedRows);
    for (const panel of spec.panels) {
      if (panel.viz !== "health" || contentPanels.has(panel.id) && !resized.has(panel.id)) continue;
      const item = (canEdit && draft ? draft : baseline).find(item => item.i === panel.id);
      const measured = measuredRows.get(panel.id);
      if (item && measured !== undefined && measured > item.h) rows.set(panel.id, measured);
    }
    return rows;
  }, [spec, stackedRows, measuredRows, contentPanels, resized, canEdit, draft, baseline]);
  const layout = useMemo(() => {
    const activeDraft = canEdit ? draft : undefined;
    const items = (activeDraft ?? baseline).map(item => {
      if (activeDraft || independentRows.has(item.i)) return item;
      if (!contentPanels.has(item.i) || resized.has(item.i)) return item;
      return {...item, h: measuredRows.get(item.i) ?? item.h};
    });
    const withIndependentHeight = (item: Layout[number]) => {
      const h = independentRows.get(item.i);
      if (h === undefined) return item;
      // These panels follow content height. The resize handle can still change their width.
      if (canEdit) return {...item, h, minH: h, maxH: stackedRows.has(item.i) ? h : item.maxH};
      return {...item, h, maxH: breakpoint === "sm" || item.w === 12 ? undefined : item.maxH};
    };
    if (breakpoint === "sm") return verticalCompactor.compact(items
      .sort((a, b) => a.y - b.y || a.x - b.x).map(item => withIndependentHeight({ ...item, x: 0, w: 12 })), 12);
    if (activeDraft && !independentRows.size) return activeDraft;
    const bands = new Map<number, number>();
    for (const item of items) {
      if (!independentRows.has(item.i)) bands.set(item.y, Math.max(bands.get(item.y) ?? 0, item.h));
    }
    return verticalCompactor.compact(items.map(item => {
      if (independentRows.has(item.i)) return withIndependentHeight(item);
      return !activeDraft && contentPanels.has(item.i) ? {...item, h: bands.get(item.y)!} : item;
    }), 12);
  }, [baseline, breakpoint, canEdit, contentPanels, draft, measuredRows, independentRows, stackedRows, resized]);
  const dirty = Boolean(draft);
  const withLayout = (panels: Panel[]) => {
    if (!draft) return { ...spec, panels };
    const ids = new Set(panels.map(panel => panel.id));
    const savedItems = new Map(savedLayout(draft.filter(item => ids.has(item.i))).map(item => [item.i, item]));
    return { ...spec, panels: panels.map(panel => {
      const g = savedItems.get(panel.id);
      if (!g) return panel;
      const autoHeight = contentPanels.has(panel.id) && !resized.has(panel.id);
      return { ...panel, grid: { x: g.x, y: g.y, w: g.w, h: g.h, auto_height: autoHeight || undefined } };
    }) };
  };
  const saved = (record: DashboardRecord) => { client.setQueryData(dashboardKey(dashboardId), record); };
  const save = useMutation({
    mutationFn: () => replaceDashboard(dashboardId, withLayout(spec.panels), version, "Edited layout"),
    onSuccess: record => { saved(record); onEditExit?.(); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => dirty
      ? replaceDashboard(dashboardId, withLayout(spec.panels.filter((p) => p.id !== id)), version, "Removed a panel and saved layout")
      : patchDashboard(dashboardId, [{ op: "remove_panel", id }], version, "Removed a panel"),
    onSuccess: record => {
      saved(record);
      if (record.spec.panels.length === 0) onEditExit?.();
    },
  });
  const duplicate = useMutation({
    mutationFn: (panel: Panel) => {
      const copy = { ...panel, id: newPanelId(spec.panels), title: `${Array.from(panel.title).slice(0, 73).join("")} (copy)`, grid: undefined };
      if (dirty) {
        const panels = [...spec.panels];
        panels.splice(panels.findIndex((p) => p.id === panel.id) + 1, 0, copy);
        return replaceDashboard(dashboardId, withLayout(panels), version, "Duplicated a panel and saved layout");
      }
      return patchDashboard(dashboardId, [{ op: "add_panel", after: panel.id, panel: copy }], version, "Duplicated a panel");
    },
    onSuccess: saved,
  });
  const resetMutations = () => { save.reset(); remove.reset(); duplicate.reset(); };
  useEffect(() => { if (!editing) resetMutations(); }, [editing]);
  const loadLatest = () => {
    resetMutations();
    onEditExit?.();
    void client.invalidateQueries({ queryKey: dashboardKey(dashboardId) });
  };
  const copyLink = async (panelId: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", panelId);
    url.searchParams.delete("edit");
    if (await writeClipboard(url.toString())) {
      setCopyFeedback(undefined);
      toast({ tone: "success", message: "Link copied" });
    } else {
      setCopyFeedback(`Copy this URL: ${url.toString()}`);
    }
  };
  const group = `dashboard-${dashboardId}`;

  const context = (panel: Panel): ExplainContext => ({
    dashboard_id: dashboardId, version, panel_id: panel.id, title: interpolate(panel.title, vars),
    from_ms: results.get(panel.id)?.from_ms, to_ms: results.get(panel.id)?.to_ms,
    vars, error: results.get(panel.id)?.error, status: results.get(panel.id)?.status, diagnosis: results.get(panel.id)?.diagnosis,
    stale_since: staleAt.get(panel.id), truncated: results.has(panel.id) ? Boolean(results.get(panel.id)?.frame?.truncated || results.get(panel.id)?.previous?.truncated) : undefined, note: results.get(panel.id)?.frame?.note,
    // Authored absolute bounds retain their precision; the observed window is milliseconds.
    spec: { ...panel, dashboard_time: time },
  });
  const card = (panel: Panel, height: number | undefined, fullscreen = false, expandStackedTable = false) => <PanelCard panel={panel} title={interpolate(panel.title, vars)} result={results.get(panel.id)} loading={fetching && fetchingIds.includes(panel.id)} height={height} group={group} editing={canEdit && !fullscreen} agentAvailable={agentAvailable} expandStackedTable={expandStackedTable}
    onHeightChange={!fullscreen && panel.id !== view && (panel.viz === "table" || panel.viz === "health" || contentPanels.has(panel.id) && !resized.has(panel.id)) ? measure.get(panel.id) : undefined} selectedForEdit={!fullscreen && panelEdit?.panel?.id === panel.id}
    suspended={!fullscreen && panel.id === view}
    menuRef={!fullscreen ? node => { if (node) menus.current.set(panel.id, node); else menus.current.delete(panel.id); } : fullscreenMenu}
    compare={time.compare === "previous_period"} range={panel.time?.range ?? time.range} annotations={annotations} vars={vars} onVariable={onVariable} clearableVariables={clearableVariables}
    {...panelHandlers(panel, results.get(panel.id), onVariable, onPoint ? selection => onPoint(panel, selection) : undefined)}
    onRangePending={pending => onRangePending?.(panel.id, pending)} onZoom={onZoom} zoomed={zoomed} onZoomReset={onZoomReset} onWiden={onWiden}
    onRetry={onRetry ? () => onRetry(panel.id) : undefined}
    onView={() => onView(panel.id)}
    onCopyLink={() => { void copyLink(panel.id); }}
    onEdit={canManage && dashboardId && (panel.query || typeof panel.sql === "string") ? () => { editReturnFocus.current = fullscreen ? fullscreenMenu.current : menus.current.get(panel.id) ?? null; setPanelEdit({ panel, spec, version }); } : undefined}
    onExplain={agentAvailable && dashboardId ? () => onOpenChat(explainPrompt(context(panel)), { answer_only: true, context: panelContext(context(panel)) }) : undefined}
    onFix={agentAvailable && dashboardId && canManage ? () => onOpenChat(fixPrompt(context(panel)), { context: panelContext(context(panel)) }) : undefined}
    staleAt={staleAt.get(panel.id)} onDuplicate={canEdit && !fullscreen ? () => duplicate.mutate(panel) : undefined}
    onRemove={canEdit && !fullscreen ? () => remove.mutate(panel.id) : undefined} />;

  const viewed = spec.panels.find((p) => p.id === view);
  const mutationError = editing ? save.error ?? remove.error ?? duplicate.error : null;
  const conflict = mutationError instanceof ApiError && mutationError.code === "dashboard_version_conflict";
  // Responsive compaction can emit a layout on mount or viewport changes.
  // Only user drag/resize completions should become edits to persist.
  const changeLayout = (next: Layout, heightEdit?: string) => {
    if (!canEdit) return;
    if (next.some(item => {
      const current = layout.find(entry => entry.i === item.i);
      return !current || item.x !== current.x || item.y !== current.y || item.w !== current.w || (item.i === heightEdit || !independentRows.has(item.i)) && item.h !== current.h;
    })) setDraft(next.map(item => {
      if (item.i === heightEdit || !independentRows.has(item.i)) return item;
      const saved = draft?.find(entry => entry.i === item.i) ?? baseline.find(entry => entry.i === item.i);
      return saved ? {...item, h: saved.h, minH: saved.minH, maxH: saved.maxH} : item;
    }));
  };
  const editActions = editing && spec.panels.length > 0 ? <>
    {canManage && dashboardId && <Button size="sm" variant="default" onClick={event => { editReturnFocus.current = event.currentTarget; setPanelEdit({ spec, version }); }}>Add panel</Button>}
    <Button size="sm" variant="subtle" onClick={onEditExit}>Cancel</Button>
    <Tooltip label="No layout changes" disabled={dirty}>
      <span><Button className="dashboard-save-layout" size="sm" disabled={!dirty || !canEdit} aria-description={!dirty ? "No layout changes" : undefined}
        loading={save.isPending} onClick={() => save.mutate()}>Save layout</Button></span>
    </Tooltip>
  </> : null;
  return <div ref={container} style={{ minWidth: 0 }}>
    {toolbar ? toolbar(editActions) : editActions && <Group mb="sm">{editActions}</Group>}
    {spec.panels.length === 0 && <DataState bare variant="page" state="empty" empty={{
      title: "No panels yet", description: "Add a panel to see telemetry on this dashboard.",
      action: canManage && <Button onClick={event => { editReturnFocus.current = event.currentTarget; setPanelEdit({ spec, version }); }}>Add panel</Button>,
    }} />}
    {editing && spec.panels.length > 0 && <Text mb="sm" size="sm" c="dimmed">{canEdit ? "Drag panel headers to move them. Drag the corners to resize." : "Layout editing is available only on a wider screen."}</Text>}
    {conflict && <Box mb="sm"><Notice tone="warning">Someone saved this dashboard since you opened it. Load the latest version, then redo your change. <Button size="compact-sm" onClick={loadLatest}>Load latest</Button></Notice></Box>}
    {mutationError && !conflict && <Box mb="sm"><Notice tone="danger">{mutationError.message}</Notice></Box>}
    {copyFeedback && <Box mb="sm"><Notice tone="info">{copyFeedback}</Notice></Box>}
    {spec.panels.length > 0 && !gridReady && <div data-grid-placeholder style={{ height: gridPixels(Math.max(...baseline.map(l => l.y + l.h))) }} />}
    {spec.panels.length > 0 && gridReady && <Responsive width={width} style={{ "--dashboard-grid-gap": `${margin}px` } as CSSProperties} className={`dashboard-grid${canEdit ? " dashboard-grid-editing" : ""}`} layouts={{ lg: breakpoint === "lg" ? layout : baseline, md: breakpoint === "md" ? layout : baseline, sm: breakpoint === "sm" ? layout : baseline.map(item => ({ ...item, x: 0, w: 12 })) }} breakpoints={{ lg: 1100, md: 800, sm: 0 }} cols={{ lg: 12, md: 12, sm: 12 }}
      rowHeight={gridUnit} margin={[margin, 0]} containerPadding={[0, 0]} compactor={verticalCompactor} dragConfig={{enabled:canEdit,handle:".panel-drag",cancel:"button"}} resizeConfig={{enabled:canEdit}}
      onDragStop={next => changeLayout(next)} onResizeStop={(next, oldItem, newItem) => {
        const heightEdit = oldItem && newItem && oldItem.h !== newItem.h && !stackedRows.has(newItem.i) &&
          newItem.h > (independentRows.get(newItem.i) ?? 0) ? newItem.i : undefined;
        if (heightEdit) setResized(previous => new Set(previous).add(heightEdit));
        changeLayout(next, heightEdit);
      }}>
      {spec.panels.map(panel => {
        const item = layout.find(item => item.i === panel.id);
        const height = gridPixels(item?.h ?? defaultRows(panel) * unitsPerRow);
        return <div key={panel.id} data-panel={panel.id}><div style={{ height: "calc(100% - var(--dashboard-grid-gap))" }}>{card(panel, height, false, breakpoint === "sm" || item?.w === 12)}</div></div>;
      })}
    </Responsive>}
    <PanelFullscreen shortcutScope={shortcutScope} onShortcuts={onShortcuts} escapeEnabled={!overlayOpen && !panelEdit} opened={Boolean(view)} onClose={() => onView(undefined)} title={viewed ? interpolate(viewed.title, vars) : "Missing panel"} returnFocusTo={() => returnViewFocus?.(focusedPanel.current) ?? menus.current.get(focusedPanel.current ?? "") ?? menus.current.values().next().value}>
      {viewed ? <div style={{ height: "calc(100vh - 120px)" }}>{card(viewed, fullscreenPanelHeight(viewed, windowHeight - 140), true, true)}</div> : <Box><Notice tone="warning">This panel is missing from the dashboard. The shared link may be out of date.</Notice></Box>}
    </PanelFullscreen>
    {panelEdit && dashboardId && <Suspense fallback={<Modal opened onClose={closePanelEdit} title="Loading the panel editor"><DataState state="loading" loadingLabel="Loading the panel editor" rows={3} /></Modal>}>
      <PanelEditor dashboardId={dashboardId} version={panelEdit.version} spec={withLayout(panelEdit.spec.panels)} layoutChanged={canEdit && dirty} panel={panelEdit.panel} time={time} vars={vars} onClose={closePanelEdit} />
    </Suspense>}
  </div>;
}
