import { DashboardSkeleton } from "./dashboard-skeleton";
import { LiveDataMeta } from "../live-data-meta";
import { DataState, Notice, PageHeader } from "@labstack/ui";
import { Anchor, Box, Button, Group, Stack, Title } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { Copy, LinkBreak } from "@phosphor-icons/react";
import { iconSize } from "../icons";
import { Timestamp } from "../timestamp";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { followLink } from "../navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ALL, type DashboardSpec, type VarValue } from "../../../panels/types";
import { usePitotApp, type TurnOptions } from "../app-context";
import { ApiError, dashboardKey, dashboardsKey, getDashboard, listDashboards, queryExemplars, getTrace, resolveVariables } from "./api";
import { PanelGrid } from "./grid";
import { DrillDrawer } from "./drill";
import { DuplicateDialog } from "./duplicate-dialog";
import { parseDrill } from "./drill-state";
import { effectiveTime, type DashboardSearch } from "./search";
import { Toolbar } from "./toolbar";
import { HistoryDrawer } from "./history";
import { dashboardDataPredicate } from "./cache";
import { useBrushZoom } from "./use-brush-zoom";
import { usePanelResults } from "./use-panel-results";
import { useVariableOptions } from "./use-variables";
import { VariableBar } from "./variable-bar";
import { useShortcuts } from "./use-shortcuts";
import { ShortcutsHelp } from "./shortcuts-help";
import { useShortcutsHandler } from "../shortcuts-event";
import { useViewer } from "../auth";
import { useShortcutPreference } from "./shortcut-preference";
import { usePanelViewFocus } from "./use-panel-view-focus";

import { resolvedVariables } from "../../../panels/variables";
import { drillSelection } from "./panel-handlers";
import { retryQuery } from "./query-policy";
import type { DrillClient } from "./drill-client";
import { spanExtras } from "./trace/span-extras";
const drillClient: DrillClient = { exemplars: queryExemplars, trace: getTrace, span: spanExtras };

const zoomOut: Record<string, string> = { "5m": "15m", "15m": "1h", "1h": "3h", "3h": "6h", "6h": "12h", "12h": "24h", "24h": "2d", "2d": "7d", "7d": "30d", "30d": "30d" };

export function DashboardPage({ dashboardId, search, onSearch, onOpen }: { dashboardId: string; search: DashboardSearch; onSearch(next: DashboardSearch, replace?: boolean): void; onOpen(id: string, replace?: boolean): void }) {
  const { agentAvailable, openChat, selectThread } = usePitotApp();
  const list = useQuery({ queryKey: dashboardsKey, queryFn: listDashboards, staleTime: 15_000 });
  const record = useQuery({ queryKey: dashboardKey(dashboardId), queryFn: ({ signal }) => getDashboard(dashboardId, signal), retry: (count, error) => !(error instanceof ApiError && error.code === "not_found") && count < 2 });

  if (record.isLoading) return <Box component="section" aria-label="Dashboard" maw={1600} mx="auto" px={{ base: "md", sm: "xl" }} pt="lg" pb="xl"><DataState state="loading" loadingLabel="Loading dashboard" skeleton={<DashboardSkeleton />} /></Box>;
  const missing = record.error instanceof ApiError && record.error.code === "not_found";
  if (missing || record.error || !record.data) {
    const available = list.data?.filter(board => board.id !== dashboardId);
    const fallback = available?.find(board => board.is_default) ?? available?.[0];
    const name = list.data?.find(board => board.id === dashboardId)?.name ?? "this dashboard";
    const cause = record.error instanceof ApiError
      ? record.error.status === 403 ? `You don't have access to ${name}.` : `The server couldn't load ${name}.`
      : `Pitot couldn't reach the server to load ${name}.`;
    return <Box maw={1600} mx="auto" px={{ base: "md", sm: "xl" }} pt="lg" pb="xl" className="dashboard-page-failure">
      {missing ? <DataState variant="page" state="empty" empty={{
        title: "Dashboard not found",
        icon: <LinkBreak size={iconSize.action} />,
        description: "The link may be out of date, or someone may have deleted the dashboard.",
        action: fallback ? <Button onClick={() => onOpen(fallback.id, true)}>{fallback.is_default ? "Open your default dashboard" : "Open another dashboard"}</Button>
          : <Button renderRoot={props => <Link {...props} to="/dashboards" />}>Browse dashboards</Button>,
      }} /> : <DataState variant="page" state="error" error={{
        title: "Couldn't load this dashboard",
        message: cause,
        onRetry: () => void record.refetch(),
      }} />}
    </Box>;
  }
  const sourceThreadId = agentAvailable ? list.data?.find(board => board.id === dashboardId)?.origin?.thread_id : undefined;
  const sourceChat = sourceThreadId && <Anchor size="xs" href={`/chat/${encodeURIComponent(sourceThreadId)}`}
    onClick={followLink(() => selectThread(sourceThreadId))}>Open source chat</Anchor>;
  return <Loaded sourceChat={sourceChat} key={record.data.id} id={record.data.id} version={record.data.version} spec={record.data.spec} search={search} onSearch={onSearch} onOpen={onOpen} agentAvailable={agentAvailable} openChat={openChat} />;
}

function Loaded({ id, version, spec, sourceChat, search, onSearch, onOpen, agentAvailable, openChat }: { id: string; version: number; spec: DashboardSpec; sourceChat?: ReactNode; search: DashboardSearch; onSearch(next: DashboardSearch, replace?: boolean): void; onOpen(id: string): void; agentAvailable: boolean; openChat(prompt?: string, options?: TurnOptions): void }) {
  const phone = useMediaQuery("(width < 48em)", false, { getInitialValueInEffect: false });
  // Loading this owner-scoped record proves manage-own capability on the server.
  const canManage = true;
  const [duplicating, setDuplicating] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  useShortcutsHandler(useCallback(() => setHelpOpen(true), []));
  const region = useRef<HTMLElement>(null);
  const scope = useId();
  const preference = useShortcutPreference(useViewer().id);
  const viewFocus = usePanelViewFocus(region);
  const [ranges, setRanges] = useState<Set<string>>(() => new Set());
  const rangePending = useCallback((id: string, pending: boolean) => setRanges(previous => {
    if (previous.has(id) === pending) return previous;
    const next = new Set(previous); if (pending) next.add(id); else next.delete(id); return next;
  }), []);
  const client = useQueryClient();
  const [restoreRefresh, setRestoreRefresh] = useState<number>();
  const { zoom, reset: resetBrush, resetZoom, zoomed } = useBrushZoom(search, onSearch);
  const time = effectiveTime(spec, search);
  const [refresh, setRefresh] = useState(time.refresh ?? "30s");
  // Zooming out keeps a relative range relative; only an absolute range widens by half each side.
  const widen = () => {
    if (time.from && time.to) {
      const from = Date.parse(time.from);
      const to = Date.parse(time.to);
      const half = (to - from) / 2;
      onSearch({ ...search, range: undefined, from: new Date(from - half).toISOString(), to: new Date(to + half).toISOString() });
    } else onSearch({ ...search, range: zoomOut[time.range ?? "1h"] ?? "1h", from: undefined, to: undefined });
  };
  const compare = search.compare ? search.compare === "1" : spec.time.compare === "previous_period";
  const vars = search.vars ?? {};
  const options = useVariableOptions(`dashboard-${id}`, spec, time, vars, resolveVariables, retryQuery);
  const resolvedVars = useMemo(() => resolvedVariables(spec.variables, vars, options.currentData), [spec.variables, vars, options.currentData]);
  // Panel widths come from the layout and the viewport, known at first
  // render, so the first batch already carries them and no second request
  // follows once the grid has measured itself.
  const [viewport, setViewport] = useState(() => window.innerWidth);
  useEffect(() => {
    let timer = 0;
    const onResize = () => { window.clearTimeout(timer); timer = window.setTimeout(() => setViewport(window.innerWidth), 300); };
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); window.clearTimeout(timer); };
  }, []);
  const widths = useMemo(() => {
    const container = Math.max(320, Math.min(viewport - 64, 1600));
    return Object.fromEntries(spec.panels.map((p) => [p.id, (container / 12) * (p.grid?.w ?? p.width ?? 6)]));
  }, [viewport, spec]);
  const [visible, setVisible] = useState<string[]>(() => spec.panels.map((p) => p.id));
  const currentVisible = useMemo(() => visible.filter((panelId) => spec.panels.some((panel) => panel.id === panelId)), [visible, spec.panels]);
  const data = usePanelResults({ dashboardId: id, version, spec, time, vars: resolvedVars, compare, widths, visible: currentVisible, refresh: ranges.size ? "off" : refresh, enabled: options.ready });
  useEffect(() => {
    if (restoreRefresh !== version) return;
    // Run after both hooks have committed their observers to the restored keys.
    // Do not restart a new-spec request already in flight.
    void client.refetchQueries({ predicate: dashboardDataPredicate(id), type: "active", stale: true }, { cancelRefetch: false });
  }, [restoreRefresh, version, id, client]);
  const annotations = useMemo(() => data.annotations ? {
    ...data.annotations,
    deploys: spec.annotations?.deploys === false ? [] : data.annotations.deploys,
    anomalies: spec.annotations?.anomalies === false ? [] : data.annotations.anomalies,
  } : undefined, [data.annotations, spec.annotations?.deploys, spec.annotations?.anomalies]);
  const loadError = options.error ?? data.error;
  const setVar = (name: string, value: VarValue | undefined) => {
    const next = { ...vars };
    if (value === undefined) delete next[name];
    else next[name] = value;
    onSearch({ ...search, vars: next }, true);
  };

  const edit = () => onSearch({ ...search, edit: search.edit === "1" ? undefined : "1" });
  const onView = (view?: string) => { if (view) viewFocus.remember(view); onSearch({ ...search, view }, view === undefined); };
  useShortcuts(region, {
    r: () => { if (spec.panels.length) data.refetch(); }, e: () => { if (spec.panels.length) edit(); }, h: () => setHistoryOpen(true), "?": () => setHelpOpen(true),
    f: target => { if (search.view) { onView(); return; } const panel = target.closest<HTMLElement>("[data-panel]")?.dataset.panel; if (panel && spec.panels.some(p => p.id === panel)) onView(panel); },
  }, {modalOpen: historyOpen || helpOpen || Boolean(search.drill), fullscreenScope: search.view ? scope : undefined, enabled: preference.enabled});
  return <Box component="section" ref={region} aria-label="Dashboard" maw={1600} mx="auto" px={{ base: "md", sm: "xl" }} pt="lg" pb="xl">
    <Stack gap="sm" mb="md">
        <PageHeader title={spec.name} description={spec.description || "Monitor your services and investigate changes."} meta={<Group gap="xs">
          {spec.panels.length > 0 && <LiveDataMeta freshnessOnly updatedAt={data.updatedAt} />}
          {sourceChat}
        </Group>} actions={canManage && !phone ? <Button variant="default" size="sm" leftSection={<Copy />} onClick={() => setDuplicating(true)}>Duplicate dashboard</Button> : undefined} />
      {Object.entries(vars).filter(([, v]) => v !== ALL).length > 0 && <Group gap={6}>
        {Object.entries(vars).filter(([, v]) => v !== ALL).map(([name, value]) => <Button key={name} color="accent" size="compact-xs" variant="light" aria-label={`$${name} = ${Array.isArray(value) ? value.join(", ") : value} ×: remove filter`} onClick={() => setVar(name, undefined)}>${name} = {Array.isArray(value) ? value.join(", ") : value} ×</Button>)}
      </Group>}
      {data.annotationError && <Notice tone="warning" title="Annotations unavailable">{data.annotationError}</Notice>}
      {data.annotations?.truncated && <Notice tone="warning">Annotation history is limited.</Notice>}
    </Stack>
    {!loadError && data.skippedAt !== null && <Box data-refresh-skipped><Notice tone="info">
      The server was busy, so the latest refresh was skipped. Marked panels show data from <Timestamp inherit value={data.skippedAt} />.
    </Notice></Box>}
    {loadError && <Notice tone="danger" title={options.error ? "Variables could not be loaded" : "Panels could not be loaded"}>
      {loadError.message}
      {loadError instanceof ApiError && <ul>{loadError.problems.map((problem, index) =>
        <li key={index}>{problem.path}: {problem.message}{problem.hint ? ` (${problem.hint})` : ""}</li>)}</ul>}
    </Notice>}
    <PanelGrid toolbar={actions => <Box mb="md"><Toolbar editActions={actions} hasPanels={spec.panels.length > 0} selecting={ranges.size > 0} time={time} refresh={refresh} compare={compare} editing={search.edit === "1"} fetching={data.fetching} updatedAt={data.updatedAt}
          onRange={(range) => { resetBrush(); onSearch({ ...search, range, from: undefined, to: undefined }); }}
          onAbsolute={(from, to) => { resetBrush(); onSearch({ ...search, range: undefined, from, to }); }}
          onZoomOut={widen}
          onRefresh={setRefresh} onRefreshNow={data.refetch}
          onCompare={(on) => onSearch({ ...search, compare: on ? "1" : "0" }, true)}
          onEdit={edit} onHistory={() => setHistoryOpen(true)}
          onDuplicate={canManage ? () => setDuplicating(true) : undefined}
          variables={<VariableBar inline variables={spec.variables ?? []} vars={vars} options={options.data ?? {}} onChange={setVar} />} /></Box>} dashboardId={id} version={version} spec={spec} vars={resolvedVars} results={data.results} annotations={annotations} fetching={data.fetching} fetchingIds={data.fetchingIds} staleAt={data.staleAt} time={{ ...time, compare: compare ? "previous_period" : undefined }} onEditExit={() => onSearch({ ...search, edit: undefined })} editing={search.edit === "1"} view={search.view}
      canManage={canManage} agentAvailable={agentAvailable} onOpenChat={openChat} onRetry={data.retry} onVariable={setVar} onZoom={zoom} zoomed={zoomed} onZoomReset={resetZoom} onWiden={widen} onView={onView} onRangePending={rangePending} shortcutScope={scope} onShortcuts={() => setHelpOpen(true)} overlayOpen={historyOpen || helpOpen || Boolean(search.drill)} returnViewFocus={viewFocus.restore} onVisible={setVisible}
      onPoint={(panel, selection) => {
        const selected = drillSelection(panel, data.results.get(panel.id), selection, vars);
        if (selected) onSearch({ ...search, vars: selected.vars, drill: JSON.stringify(selected.target) }, false);
      }} />
    <DrillDrawer client={drillClient} spec={spec} time={time} vars={resolvedVars} target={parseDrill(search.drill)} onChange={target => onSearch({ ...search, drill: target ? JSON.stringify(target) : undefined }, false)} />
    {duplicating && <DuplicateDialog spec={spec} onClose={() => setDuplicating(false)} onCreated={next => { setDuplicating(false); onOpen(next); }} />}
    <HistoryDrawer id={id} currentVersion={version} currentSpec={spec} opened={historyOpen} onClose={() => setHistoryOpen(false)} onRestored={record => {
      setRestoreRefresh(record.version);
      const ids = new Set(record.spec.panels.map(panel => panel.id));
      const drill = parseDrill(search.drill);
      const view = search.view && !ids.has(search.view) ? undefined : search.view;
      const nextDrill = drill && !ids.has(drill.panel_id) ? undefined : search.drill;
      if (view !== search.view || nextDrill !== search.drill) onSearch({ ...search, view, drill: nextDrill }, true);
    }} />
    <ShortcutsHelp opened={helpOpen} onClose={() => setHelpOpen(false)} fullscreen={Boolean(search.view)} enabled={preference.enabled} onEnabled={preference.change} />
  </Box>;
}
