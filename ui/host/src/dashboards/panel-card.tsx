import { logConstants } from "../../../panels/rows";
import { displayLabel } from "../../../panels/labels";
import { pixels } from "./layout";
import { LoadingSkeleton } from "../loading-skeleton";
import { DataState, Notice } from "@labstack/ui";
import { ALL, type Panel, type Selection, type VarValue } from "../../../panels/types";
import { useMergedRef } from "@mantine/hooks";
import { ActionIcon, Badge, Box, Button, Collapse, Group, Loader, Menu, Paper, Text, Tooltip, useComputedColorScheme } from "@mantine/core";
import { Timestamp } from "../timestamp";
import { ArrowsOut, ArrowCounterClockwise, CaretDown, CaretRight, ChartLine, ChatCircleText, Code, CopySimple, DotsSixVertical, DotsThree, Info, Link, PencilSimple, Table, Trash, WarningCircle } from "@phosphor-icons/react";
import { iconSize } from "../icons";
import type { PanelDisplayResult } from "./panel-result";
import type { AnnotationsResponse } from "../../../panels/annotations";
import { panelTimeLabel } from "../../../panels/interaction";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { plural } from "../../../format";
import { PanelData, PanelSpec } from "./inspect";
import type { MapView } from "./viz/service-map";
import { ChartHintContext, compactHint } from "./chart-keyboard";
import { Viz } from "./viz";
import type { RowControls } from "./viz/table";
import { PanelTooltipContext } from "./panel-fullscreen";

export function PanelCard({ panel, title, result, loading, compare, range, height, group, editing, agentAvailable, annotations, vars, onSelect, onPoint, onVariable, onZoom, onRangePending, onZoomReset, onWiden, zoomed, onView, onCopyLink, onExplain, onFix, onRetry, onRemove, onDuplicate, onEdit, staleAt, traceLinks, controls, suspended = false, menuRef, onClearFilter, clearableVariables, onHeightChange, selectedForEdit, initialView = "Chart", resultMode = false, resultActions, resultHeading, resultControls, beforeResult, hideSpec }: {
  resultMode?: boolean; resultActions?: ReactNode; resultHeading?: string; resultControls?: ReactNode; beforeResult?: ReactNode;
  hideSpec?: boolean;
  initialView?: "Chart" | "Data" | "Spec";
  compare?: boolean; range?: string; panel: Panel; title: string; result?: PanelDisplayResult; loading: boolean; height?: number; group: string; editing: boolean; agentAvailable: boolean;
  annotations?: AnnotationsResponse; vars?: Record<string, VarValue>; traceLinks?: "button"; controls?: RowControls;
  onSelect?: (value: string) => void; onView?(): void; onCopyLink?: () => void; onExplain?: () => void; onFix?: () => void; onRetry?(): void; onRemove?: () => void; onDuplicate?: () => void; staleAt?: number;
  suspended?: boolean; menuRef?: Ref<HTMLButtonElement>; onEdit?(): void;
  onVariable?: (name: string, value: string) => void; onPoint?: (selection: Selection) => void; onZoom?: (from: number, to: number) => void;
  zoomed?: boolean; onZoomReset?: () => void;
  /** Widens the page's time range; the empty state offers it only when given. */
  onWiden?: () => void; onClearFilter?: () => void; clearableVariables?: readonly string[]; onHeightChange?(height: number, stacked: boolean): void; selectedForEdit?: boolean; onRangePending?(pending: boolean): void;
}) {
  const [keyboardHint, setKeyboardHint] = useState<string>();
  const chartHint = useMemo(() => ({setHint: setKeyboardHint}), []);
  const dark = useComputedColorScheme("light") === "dark";
  const card = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const intrinsic = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const subtitleText = useRef<HTMLParagraphElement>(null);
  const [truncatedSubtitle, setTruncatedSubtitle] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!staleAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [staleAt]);
  const [view, setView] = useState(initialView);
  const [mapView, setMapView] = useState<MapView>();
  const onMapView = useCallback((next: MapView) => setMapView(next), []);
  const loadingBody = !suspended && !result && panel.viz !== "text" && view === "Chart";
  const bodyHeight = height === undefined ? resultMode ? 280 : 96 : Math.max(40, height - 88);
  const description = resultMode ? undefined : panel.description?.trim();
  const subtitle = description?.split(/(?<=\.)\s+|\r?\n/, 1)[0];
  useLayoutEffect(() => {
    const element = subtitleText.current;
    if (!element) return;
    const measure = () => setTruncatedSubtitle(element.scrollWidth > element.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    void document.fonts?.ready?.then(measure);
    return () => observer.disconnect();
  }, [subtitle]);
  const constants = logConstants(panel, result?.frame, resultMode);
  const empty = emptyCopy(result?.diagnosis, panel, vars);
  const filter = empty.filter;
  const resetFilter = filter && clearableVariables?.includes(filter) && onVariable ? () => onVariable(filter, ALL) : onClearFilter;
  const canvas = ["timeseries", "bar", "heatmap", "histogram", "scatter", "state_timeline", "gauge", "service_map"].includes(panel.viz);
  const scrolls = !resultMode && (view !== "Chart" || !canvas || !result || result.status !== "ok" || result.frame?.truncated || result.previous?.truncated);
  const rows = ["table", "logs", "traces", "log_patterns", "text"].includes(panel.viz);
  const hasViewMenu = !resultMode || view !== "Chart" || !rows && Boolean(result?.frame);
  const note = result?.frame?.note;
  const refreshError = result?.frame && result.error;
  const retryable = Boolean(result?.request_error?.length);
  const fixable = Boolean(result?.error) && !retryable;
  const refreshAge = staleAt ? `Showing data from ${relativeTime(staleAt, now)}` : undefined;
  const refreshDetails = refreshError ? `${refreshAge ? `${refreshAge}. ` : ""}${refreshError}` : undefined;
  const refreshDescription = refreshDetails && refreshDetails.length > 200 ? `${refreshDetails.slice(0, 199)}…` : refreshDetails;
  const refreshDescriptionId = useId();

  const tooltipTarget = useRef<HTMLButtonElement>(null);
  const buttonRef = useMergedRef(menuRef, tooltipTarget);
  const [menuFocused, setMenuFocused] = useState(false);
  const [menuHovered, setMenuHovered] = useState(false);
  const [tooltipDismissed, setTooltipDismissed] = useState(false);
  const tooltipOpen = Boolean(refreshError) && !tooltipDismissed && (menuFocused || menuHovered);
  const onTooltipOpen = useContext(PanelTooltipContext);
  useEffect(() => {
    onTooltipOpen?.(tooltipOpen);
    return () => onTooltipOpen?.(false);
  }, [onTooltipOpen, tooltipOpen]);
  const closeTooltip = useCallback(() => {
    setTooltipDismissed(true);
    setMenuFocused(false);
    setMenuHovered(false);
  }, []);
  useEffect(() => {
    if (!tooltipOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeTooltip();
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [tooltipOpen, closeTooltip]);
  const notes = [...new Set([
    staleAt && !refreshError ? `Stale: last updated ${relativeTime(staleAt, now)}` : undefined,
    result?.frame?.truncated || result?.previous?.truncated ? "Truncated: showing limited data" : undefined,
    note, result?.annotation_error,
    // A count that matched nothing shows its 0; the diagnosis says why.
    result?.status === "ok" ? result.diagnosis : undefined,
    result?.annotation_scope?.limited ? "Annotation service scope is limited." : undefined,
  ].filter((text): text is string => Boolean(text)))];
  const tableView = !suspended && Boolean(result?.frame) && (view === "Data" || view === "Chart" && rows && panel.viz !== "text");
  const padding = tableView ? resultMode && !beforeResult ? "12px 0" : "0 0 12px" : panel.viz === "stat" && view === "Chart" ? "4px 16px 8px" : "12px 16px 16px";
  const chartTable = tableView && view === "Chart" && panel.viz === "table";
  const [stackedTable, setStackedTable] = useState(false);
  const contentLimit = view === "Chart" && (panel.viz === "text" || panel.viz === "health") ? pixels(40) - 88 : 420;
  useLayoutEffect(() => {
    const content = intrinsic.current;
    const scrollport = body.current;
    if (!scrollport || !chartTable && !onHeightChange) return;
    const paddingHeight = tableView ? 12 : panel.viz === "stat" && view === "Chart" ? 12 : 28;
    const measure = () => {
      const headings = chartTable ? scrollport.querySelector('.dashboard-table-box[data-viz="table"] thead') : null;
      // The container query hides the header when it stacks the rows.
      const stacked = headings !== null && getComputedStyle(headings).display === "none";
      setStackedTable(stacked);
      if (!content || !onHeightChange) return;
      const height = content.getBoundingClientRect().height + paddingHeight;
      onHeightChange(Math.min(height, stacked ? Infinity : contentLimit) +
        (header.current?.getBoundingClientRect().height ?? 0) + (footer.current?.getBoundingClientRect().height ?? 0) + 2, stacked);
    };
    const observer = new ResizeObserver(measure);
    for (const element of [header.current, content, footer.current, chartTable && scrollport]) if (element) observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [onHeightChange, panel.viz, tableView, chartTable, view, notes.length, contentLimit]);
  const [fade, setFade] = useState<{bottom:number}>();
  const [horizontalFade, setHorizontalFade] = useState<{ top: number; height: number; width?: number }>();
  useLayoutEffect(()=>{
    const el=body.current, parent=card.current;if(!el||!parent)return;
    if (!scrolls) { setFade(undefined); setHorizontalFade(undefined); return; }
    const measure=()=>{
      const cardRect = parent.getBoundingClientRect();
      const bodyRect = el.getBoundingClientRect();
      const bottom = Math.max(0, cardRect.bottom - bodyRect.bottom);
      const top = bodyRect.top - cardRect.top - parent.clientTop;
      const height = el.clientHeight;
      const moreColumns = tableView && el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
      // At the start of a wide table, keep the fade between whole columns.
      // The cells stay in the scrollport and scroll into view normally.
      const cutColumn = moreColumns && el.scrollLeft <= 1
        ? Array.from(el.querySelectorAll('.dashboard-table-box[data-viz="table"] thead th'), th => th.getBoundingClientRect())
          .find(th => th.left < bodyRect.right && th.right > bodyRect.right)
        : undefined;
      const width = cutColumn && cutColumn.left > bodyRect.left ? Math.ceil(bodyRect.right - cutColumn.left) : undefined;
      setHorizontalFade(old => moreColumns ? (old?.top === top && old.height === height && old.width === width ? old : { top, height, width }) : undefined);
      const overflowing=el.scrollHeight>el.clientHeight;
      setFade(old=>overflowing?(old?.bottom===bottom?old:{bottom}):undefined);
    };
    measure();const observer=new ResizeObserver(measure);observer.observe(el);
    if(el.firstElementChild)observer.observe(el.firstElementChild);
    const mutations=new MutationObserver(measure);mutations.observe(el,{childList:true,subtree:true,attributes:true,characterData:true});
    el.addEventListener("scroll", measure, { passive: true });
    return ()=>{observer.disconnect();mutations.disconnect();el.removeEventListener("scroll", measure);};
  },[result,view,tableView,scrolls,height,notes.length]);
  const errorDetailsId = useId();
  const content = <>
    {suspended ? <DataState bare state="empty" empty={{ title: "Shown in full-screen" }} /> : view === "Data" ? <PanelData panel={panel} result={result} /> : view === "Spec" ? <PanelSpec panel={panel} /> : !result && panel.viz !== "text" ? <DataState state="loading" loadingLabel={`Loading panel ${title || panel.id}`} skeleton={<LoadingSkeleton viz={panel.viz} />} />
        : (result?.status === "error" || result?.status === "invalid") ? <Box data-panel-error={result.reason !== "busy" || undefined} data-panel-busy={result.reason === "busy" || undefined} style={{minWidth: 0, maxHeight: "100%", overflow: "auto", overflowWrap: "anywhere"}}>
          <Notice live={false} prominent={false} tone={result.reason === "busy" ? "info" : "danger"} title={result.reason === "busy" ? "The server is busy. Try again shortly." : result.status === "invalid" ? "This panel is invalid" : "This query could not run."} retryLabel="Retry" onRetry={retryable || result.reason === "busy" ? onRetry : undefined}>
            {(onEdit || result.error || result.problems?.length) ? <Group gap="xs" mt={4}>
              {onEdit && <Button variant="default" size="sm" onClick={onEdit}>Edit panel</Button>}
              {(result.error || result.problems?.length) ? <Button variant="subtle" size="sm" aria-expanded={detailsOpen} aria-controls={errorDetailsId} rightSection={<CaretDown style={{ transform: detailsOpen ? "rotate(180deg)" : undefined }} />} onClick={() => setDetailsOpen(open => !open)}>{detailsOpen ? "Hide details" : "View details"}</Button> : null}
            </Group> : null}
            <Collapse id={errorDetailsId} expanded={detailsOpen} transitionDuration={0}>
              {detailsOpen && <>
                <Text data-panel-error-message={result.reason !== "busy" || undefined} title={result.error} size="xs" style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{result.error}</Text>
                {result.problems?.map((problem, i) => <Text key={i} size="xs"><code>{problem.path}</code>{problem.message !== result.error && `: ${problem.message}`}{problem.hint && ` — ${problem.hint}`}</Text>)}
              </>}
            </Collapse>
          </Notice>
          {fixable && agentAvailable && onFix && <Button size="sm" variant="light" onClick={onFix}>Ask Pitot to fix it</Button>}
        </Box>
        : result?.status === "empty" ? <DataState bare state="empty" empty={{title: empty.title, description: <Text size="sm" style={{ overflowWrap: "anywhere" }}>{empty.description}</Text>, action:
          empty.filtered && resetFilter ? <Button variant="default" size="sm" onClick={resetFilter}>Clear filter</Button>
          : zoomed && onZoomReset ? <Button variant="default" size="sm" onClick={onZoomReset}>Reset zoom</Button>
          : onWiden && !panel.time?.range ? <Button variant="default" size="sm" onClick={onWiden}>Widen time range</Button> : undefined}} />
        : <ChartHintContext.Provider value={chartHint}><Viz traceLinks={traceLinks} controls={controls} onMapView={onMapView} compare={compare} range={range} panel={panel} title={title} result={result} dark={dark} height={bodyHeight} group={group} annotations={annotations} vars={vars} onSelect={onSelect} onPoint={onPoint} onVariable={onVariable} onZoom={onZoom} onRangePending={onRangePending} /></ChartHintContext.Provider>}
  </>;
  const menu = (hasViewMenu || resultActions) && <Menu position="bottom-end" withinPortal onChange={opened => {if (opened) closeTooltip();}}>
        <Menu.Target><ActionIcon ref={buttonRef} variant="subtle" color="gray" size="sm" aria-label={`${resultMode ? "Results" : title} menu${refreshDescription ? ", refresh failed" : ""}`} aria-describedby={refreshDescription ? refreshDescriptionId : undefined} onFocus={event => {
          const visible = event.currentTarget.matches(":focus-visible");
          setMenuFocused(visible);
          if (visible) setTooltipDismissed(false);
        }} onBlur={() => setMenuFocused(false)} onMouseEnter={() => {setMenuHovered(true); setTooltipDismissed(false);}} onMouseLeave={closeTooltip}>{refreshError ? <WarningCircle size={iconSize.action} color="var(--mantine-color-warn-filled)" /> : <DotsThree size={iconSize.action} />}</ActionIcon></Menu.Target>
        <Tooltip target={tooltipTarget} multiline maw="min(360px, calc(100vw - 32px))" label={<>
          {refreshAge && <Text size="xs">{refreshAge}</Text>}
          <Text data-refresh-error-message size="xs" title={refreshError || undefined} lineClamp={4} style={{overflowWrap:"anywhere"}}>{refreshError}</Text>
        </>} opened={tooltipOpen} />
        <Menu.Dropdown>
          {view !== "Chart" && <Menu.Item leftSection={<ChartLine />} data-panel-view="Chart" onClick={() => setView("Chart")}>{rows ? "View panel" : "View chart"}</Menu.Item>}
          {hasViewMenu && view !== "Data" && panel.viz !== "text" && <Menu.Item leftSection={<Table />} data-panel-view="Data" onClick={() => setView("Data")}>View data</Menu.Item>}
          {!resultMode && !hideSpec && view !== "Spec" && <Menu.Item leftSection={<Code />} data-panel-view="Spec" onClick={() => setView("Spec")}>View spec</Menu.Item>}
          {resultActions}
          {onView && <Menu.Item leftSection={<ArrowsOut />} onClick={onView}>View full screen</Menu.Item>}
          {refreshError && retryable && onRetry && <Menu.Item leftSection={<ArrowCounterClockwise />} disabled={loading} onClick={() => {closeTooltip(); onRetry();}}>Retry</Menu.Item>}
          {fixable && agentAvailable && onFix && <Menu.Item leftSection={<ChatCircleText />} onClick={onFix}>Ask Pitot to fix it</Menu.Item>}
          {agentAvailable && onExplain && <Menu.Item leftSection={<ChatCircleText />} onClick={onExplain}>Explain in chat</Menu.Item>}
          {onCopyLink && <Menu.Item leftSection={<Link />} onClick={onCopyLink}>Copy link</Menu.Item>}
          {onEdit && <Menu.Item leftSection={<PencilSimple />} onClick={onEdit}>Edit panel</Menu.Item>}
          {onDuplicate && <Menu.Item leftSection={<CopySimple />} onClick={onDuplicate}>Duplicate</Menu.Item>}
          {onRemove && <><Menu.Divider /><Menu.Item color="bad" leftSection={<Trash />} onClick={onRemove}>Remove panel</Menu.Item></>}
        </Menu.Dropdown>
      </Menu>;
  const mapName = resultMode ? "" : `${title} `;
  const fitMap = panel.viz === "service_map" && mapView?.canFit && <ActionIcon variant="subtle" color="gray" size="sm"
    aria-label={mapView.overview ? `Return to readable ${mapName}view` : `Show whole ${mapName}graph`} onClick={mapView.fit}><ArrowsOut size={iconSize.action} /></ActionIcon>;
  return <Paper ref={card} withBorder radius="md" h={height === undefined ? undefined : "100%"} p={0} className={editing ? "dashboard-panel-editing" : undefined}
    style={{ display: "flex", flexDirection: "column", minWidth: 0, position:"relative" }} data-panel={panel.id} data-panel-mode={view} data-panel-edit-selected={selectedForEdit || undefined}>
    {!resultMode && <Group ref={header} className={editing ? "panel-drag" : undefined} justify="space-between" align="flex-start" wrap="nowrap" gap="xs" px={16} pt={12} pb={tableView && !beforeResult ? 12 : 0} style={{ flexShrink: 0 }}>
      <Box miw={0} style={{ flex: 1 }}>
        <Group gap={6} wrap="nowrap">
          {editing && <Box role="img" aria-label="Drag handle" className="panel-drag-icon"><DotsSixVertical size={iconSize.action} aria-hidden /></Box>}
          <Text data-panel-title fw={600} fz="lg" truncate title={title}>{title}</Text>
          {description && truncatedSubtitle && <Tooltip label={description} multiline w={260}><ActionIcon variant="transparent" color="gray" size="xs" aria-label={`${title} description`}><Info size={iconSize.inline} /></ActionIcon></Tooltip>}
          {loading && result && <Loader size={12} aria-label="Refreshing" />}
        </Group>
        {subtitle && <Tooltip label={description} disabled={truncatedSubtitle || description === subtitle} multiline w={260} events={{ hover: true, focus: true, touch: true }}>
          <Text ref={subtitleText} data-panel-subtitle tabIndex={!truncatedSubtitle && description !== subtitle ? 0 : undefined} fz="xs" c="dimmed" truncate>{subtitle}</Text>
        </Tooltip>}
        {constants.length > 0 && <Group gap={4} mt={4}>{constants.map(({name, value}) =>
          <Badge key={name} size="xs" variant="outline" color="gray" title={`${name}: ${value}`}>{value}</Badge>)}</Group>}
        {panel.options?.highlight && <Text component="span" data-highlight-term title={`highlight: ${panel.options.highlight}`} fz="xs" c="dimmed" style={{display:"inline-block",maxWidth:"100%",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",border:"1px solid var(--labstack-border-soft)",borderRadius:4,padding:"0 5px"}}>highlight: {panel.options.highlight}</Text>}
      </Box>
      <Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
      {view !== "Chart" && <Badge variant="outline" color="gray" size="sm">{view}</Badge>}
      {panelTimeLabel(panel) && <Text size="xs" c="dimmed" role="status">{panelTimeLabel(panel)}</Text>}
      {horizontalFade && <Tooltip label="Show more columns"><ActionIcon size="sm" variant="subtle" color="gray" aria-label="Show more columns" onClick={() => {
        const scrollport = body.current;
        if (!scrollport) return;
        scrollport.focus({ preventScroll: true });
        scrollport.scrollLeft = scrollport.scrollWidth;
      }}><CaretRight size={iconSize.inline} /></ActionIcon></Tooltip>}
      {fitMap}
      {zoomed && onZoomReset && ["timeseries", "heatmap", "state_timeline"].includes(panel.viz) && <ActionIcon variant="subtle" color="gray" size="sm" aria-label={`Reset ${title} zoom`} onClick={onZoomReset}><ArrowCounterClockwise size={iconSize.action} /></ActionIcon>}
      {menu}

      </Group>
    </Group>}
    {resultMode && (resultHeading || menu || fitMap || constants.length > 0) && <Group className="result-card-heading" justify="space-between" gap="xs" wrap="nowrap" px="md" pt="sm" pb="xs">
      <Group className="result-card-title" gap="xs" miw={0}>
        <Text component="h2" fw={600} size="sm">{view === "Data" ? "Result data" : resultHeading ?? title}</Text>
        {constants.map(({ name, value }) => <Text key={name} size="xs" c="dimmed">{displayLabel(name, panel, { withUnit: false, peers: result?.frame?.columns })}: {value}</Text>)}
      </Group>
      <Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }}>
        {resultHeading && <Loader size="xs" aria-label={loading ? "Refreshing" : undefined} style={{ visibility: loading ? "visible" : "hidden" }} />}
        {resultControls}
        {fitMap}
        {menu}
      </Group>
    </Group>}
    {beforeResult}
    {/* Data and Spec scroll static text, so the body takes focus for keyboard
        scrolling. It paints the card's own ground so the scrolled content has
        an opaque backdrop that spans it, which contrast checks need, and keeps
        the card's rounded bottom corners so that ground does not square them. */}
    <Box ref={body} data-panel-body data-panel-loading={loadingBody || undefined} className="dashboard-panel-padding" data-panel-table-scroll={tableView || undefined} tabIndex={view !== "Chart" || horizontalFade || fade ? 0 : undefined} style={{ flex: height === undefined ? "0 0 auto" : "1 1 0px", position: "relative", isolation: "isolate", contain: !resultMode && (rows || view === "Data") ? "paint" : undefined, minHeight: 0, minWidth: 0, padding, marginInline: tableView ? 16 : undefined, maxHeight: !resultMode && height === undefined && !(chartTable && stackedTable) ? contentLimit : undefined, overflow: resultMode ? "visible" : !loadingBody && scrolls ? "auto" : "hidden", display: !loadingBody && (rows || view !== "Chart") ? "block" : "flex", flexDirection: "column", backgroundColor: "inherit", borderBottomLeftRadius: "inherit", borderBottomRightRadius: "inherit" }}>
      {onHeightChange ? <div ref={intrinsic} className="dashboard-panel-intrinsic">{content}</div>
        : resultMode && tableView && (panel.viz !== "logs" || view === "Data")
        ? <Box className="result-table-scroll" role="region" aria-label="Query result table" tabIndex={0}>{content}</Box> : content}
      {view === "Chart" && keyboardHint && <Text data-chart-hint aria-hidden="true" size="xs" truncate className="dashboard-chart-hint">{compactHint(keyboardHint)}</Text>}
    </Box>
    {notes.length > 0 && <Box ref={footer} data-panel-notes className="dashboard-panel-padding" pb={12} style={{ display: "flex", flexDirection: "column", gap: 4, flexShrink: 0, position: "relative", zIndex: 1, paddingTop: 8, background: "inherit", borderTop: "1px solid var(--labstack-border-soft)", borderBottomLeftRadius: "inherit", borderBottomRightRadius: "inherit" }}>
      {notes.map(text => <Text key={text} data-panel-note fz="xs" c="dimmed" role="status" style={{ overflowWrap: "anywhere" }}>{text === note ? formatPanelNote(text) : text}</Text>)}
    </Box>}
    {refreshDescription && <span id={refreshDescriptionId} hidden>{refreshDescription}</span>}
    {horizontalFade && <Box aria-hidden="true" className="dashboard-table-scroll-fade" data-column-edge={horizontalFade.width ? true : undefined}
      style={{ top: horizontalFade.top, height: horizontalFade.height, width: horizontalFade.width ? horizontalFade.width + 28 : undefined }} />}
    {fade&&<Box data-panel-scroll-fade aria-hidden="true" style={{position:"absolute",left:16,right:16,bottom:fade.bottom,height:16,pointerEvents:"none",zIndex:1,background:"linear-gradient(to bottom, transparent, var(--mantine-color-default))"}}/>}
  </Paper>;
}

function emptyCopy(diagnosis: string | undefined, panel: Panel, vars?: Record<string, VarValue>) {
  const notice = diagnosis?.match(/^No (.+?) for (.+?) in this time range\. (Without that filter, .+)$/s);
  if (notice) {
    const [, signal, selection, description] = notice;
    const field = selection.split(" ", 1)[0];
    const candidates = panel.query?.where?.filter(predicate => predicate.includes(field)) ?? [];
    const predicate = candidates.length === 1 ? candidates[0].match(/^(\w+)\s*(?:=|\bIN\b)\s*\$([a-z][a-z0-9_]*)$/i) : null;
    const variable = predicate?.[1] === field ? predicate[2] : undefined;
    const value = selection.slice(field.length + 1);
    const current = variable ? vars?.[variable] : undefined;
    const filter = current !== ALL && (Array.isArray(current) ? current.join(", ") : current) === value ? variable : undefined;
    const subject = signal === "spans" && panel.viz !== "traces" ? "requests" : panel.viz === "traces" ? "traces" : signal;
    const label = value && !selection.startsWith("the ") ? `${field} = ${value}` : selection;
    return { title: `No ${subject} match ${label}`, description, filter, filtered: true };
  }
  if (diagnosis && /Without |filters together match none|^No logs contain /.test(diagnosis)) {
    const subject = panel.viz === "logs" || panel.viz === "log_patterns" ? "logs" : panel.viz === "traces" ? "traces" : "results";
    return { title: `No ${subject} match these filters`, description: diagnosis, filtered: true };
  }
  return {
    title: "No data in this time range",
    description: diagnosis || (panel.time?.range ? "Edit the panel to change its time range." : "Widen the time range to find matching telemetry."),
  };
}

function formatPanelNote(note: string) {
  const split = note.match(/^Split at (\S+)( · .+)$/);
  if (!split) return note;
  const at = new Date(split[1]);
  if (!Number.isFinite(at.getTime())) return note;
  return <>Split at <Timestamp inherit value={split[1]} />{split[2]}</>;
}

function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  return `${plural(hours, "hour")} ago`;
}
