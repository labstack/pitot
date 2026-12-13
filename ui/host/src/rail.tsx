import { DataState, NavItem } from "@labstack/ui";
import { Box, ScrollArea, Stack, Text, UnstyledButton } from "@mantine/core";
import { ArrowClockwise, ArrowRight, CaretDown, CaretRight, ChatCircle, Plus, SquaresFour, Star } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChatRows, useChatHistory } from "./chat-history";
import { dashboardsKey, dashboardsStaleTime, listDashboards } from "./dashboards/api";
import { iconSize } from "./icons";
import { followLink, primaryPages, settingsPage, type PagePath } from "./navigation";

export type RailProps = {
  id?: string;
  agentAvailable: boolean;
  collapsed?: boolean;
  activeThreadID?: string;
  activeDashboardID?: string;
  activePath?: string;
  onNewChat: () => void;
  onSelectThread: (threadID: string) => void;
  onDeletedThread: (threadID: string) => void;
  onSelectDashboard: (dashboardID: string) => void;
  onNavigate: (path: PagePath) => void;
};

const recentLimit = 5;

export default function Rail({ id, collapsed = false, agentAvailable, activeThreadID, activeDashboardID, activePath, onNewChat, onSelectThread, onDeletedThread, onSelectDashboard, onNavigate }: RailProps) {
  const history = useChatHistory(agentAvailable && !collapsed);
  const dashboards = useQuery({ queryKey: dashboardsKey, queryFn: listDashboards, refetchInterval: 30_000, staleTime: dashboardsStaleTime, enabled: !collapsed });
  const pages = history.data?.pages ?? [];
  const threads = pages.flatMap(page => page.items);
  const recentThreads = pages[0]?.items.slice(0, recentLimit) ?? [];
  const selectedThread = threads.find(thread => thread.id === activeThreadID);
  if (selectedThread && !recentThreads.includes(selectedThread)) recentThreads.push(selectedThread);
  const boards = dashboards.data ?? [];
  const recentBoards = boards.filter(board => !board.is_default).slice(0, recentLimit);
  const shownBoards = boards.filter(board => board.is_default || recentBoards.includes(board) || board.id === activeDashboardID);

  const rail = useRef<HTMLDivElement>(null);
  const primary = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const lists = useRef<HTMLDivElement>(null);
  const [shortRail, setShortRail] = useState(false);

  useEffect(() => {
    const nodes = [rail.current, primary.current, footer.current];
    const [nav, top, bottom] = nodes;
    if (!nav || !top || !bottom || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(() => {
      const gap = parseFloat(getComputedStyle(nav).rowGap) || 0;
      setShortRail(nav.clientHeight - top.clientHeight - bottom.clientHeight - gap * 2 < 120);
    });
    for (const node of [nav, top, bottom]) resize.observe(node);
    return () => resize.disconnect();
  }, []);

  const revealKey = JSON.stringify([activePath, activeDashboardID, activeThreadID]);
  const activeItemLoaded = Boolean(selectedThread || shownBoards.some(board => board.id === activeDashboardID));
  const initialReveal = useRef<{ key: string; viewport: HTMLElement; done: boolean } | null>(null);
  const [revealRetry, setRevealRetry] = useState(0);
  const retryReveal = () => {
    if (!initialReveal.current?.done) setRevealRetry(value => value + 1);
  };
  useEffect(() => {
    if (collapsed) {
      initialReveal.current = null;
      return;
    }
    const viewport = shortRail ? rail.current : lists.current;
    if (!viewport) return;
    if (initialReveal.current?.key !== revealKey || initialReveal.current.viewport !== viewport) {
      initialReveal.current = { key: revealKey, viewport, done: false };
    }
    const reveal = initialReveal.current;
    if (reveal.done) return;
    const frame = requestAnimationFrame(() => {
      const row = viewport.querySelector<HTMLElement>('[aria-current="page"]');
      if (!row?.getClientRects().length) return;
      const label = row.closest("section")?.querySelector(".rail-section-label");
      const bounds = viewport.getBoundingClientRect();
      const active = row.getBoundingClientRect();
      const top = bounds.top + (label?.getBoundingClientRect().height ?? 0);
      if (active.top < top) viewport.scrollTop += active.top - top;
      else if (active.bottom > bounds.bottom) viewport.scrollTop += active.bottom - bounds.bottom;
      reveal.done = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [revealKey, activeItemLoaded, shortRail, collapsed, revealRetry]);

  const label = (value: string) => collapsed ? undefined : value;
  const pageRow = ({ path, label: name, Icon }: typeof primaryPages[number] | typeof settingsPage) => <NavItem
    key={path} href={path} className="shell-nav-item" title={collapsed ? name : undefined} aria-label={collapsed ? name : undefined}
    active={activePath === path || ((collapsed || path !== "/dashboards") && activePath?.startsWith(`${path}/`))}
    leftSection={<Icon size={iconSize.navigation} />} label={label(name)} onClick={followLink(() => onNavigate(path))} />;

  return <Stack id={id} ref={rail} gap="sm" h="100%" mih={0} component="nav" className="shell-rail" data-short={shortRail || undefined} aria-label="Navigation" data-rail-collapsed={collapsed || undefined}>
    <Stack ref={primary} gap={0} style={{ flexShrink: 0 }}>
      {agentAvailable && <NavItem component="button" type="button" className="shell-nav-item" aria-label={collapsed ? "New chat" : undefined}
        title={collapsed ? "New chat" : undefined} leftSection={<Plus size={iconSize.navigation} />} label={label("New chat")} onClick={onNewChat} />}
      {collapsed && agentAvailable && <NavItem href="/chat/history" className="shell-nav-item" title="Chats" aria-label="Chats"
        active={activePath === "/chat/history" || Boolean(activeThreadID)} leftSection={<ChatCircle size={iconSize.navigation} />} onClick={followLink(() => onNavigate("/chat/history"))} />}
      {primaryPages.map(pageRow)}
    </Stack>
    {collapsed ? <Box flex={1} /> :
      // Canon @labstack/ui 2026.12.10 supplies the hover-only, overlay rail scrollbar.
      <ScrollArea className="rail-lists" viewportRef={lists} type="hover" scrollbarSize={6} scrollbars={shortRail ? false : "y"}
        flex={shortRail ? "none" : 1} mih={0}>
        <Stack gap="sm">
          {agentAvailable && <RailSection title="Recent" storageKey="chats" onOpen={retryReveal}>
            {history.isPending && <DataState state="loading" loadingLabel="Loading chats" rows={0} />}
            {history.isError && <NavItem component="button" className="shell-nav-item" leftSection={<ArrowClockwise size={iconSize.navigation} />} label="Retry loading chats" onClick={() => void history.refetch()} />}
            {history.isSuccess && threads.length === 0 && <RailEmpty>No chats yet.</RailEmpty>}
            <ChatRows threads={recentThreads} activeID={activeThreadID} onSelect={onSelectThread} onDeleted={onDeletedThread} />
            {(history.hasNextPage || threads.length > recentThreads.length) && <ViewAll href="/chat/history" name="chats" active={activePath === "/chat/history"} onNavigate={onNavigate} />}
          </RailSection>}
          <RailSection title="Saved dashboards" storageKey="dashboards" onOpen={retryReveal}>
            {dashboards.isPending && <DataState state="loading" loadingLabel="Loading dashboards" rows={0} />}
            {dashboards.isError && <NavItem component="button" className="shell-nav-item" leftSection={<ArrowClockwise size={iconSize.navigation} />} label="Retry loading dashboards" onClick={() => void dashboards.refetch()} />}
            {dashboards.isSuccess && boards.length === 0 && <RailEmpty>No dashboards yet.</RailEmpty>}
            {shownBoards.map(board => <NavItem key={board.id} href={`/dashboards/${encodeURIComponent(board.id)}`} className="shell-nav-item"
              active={board.id === activeDashboardID} leftSection={<SquaresFour size={iconSize.navigation} />}
              label={<Text span inherit display="block" truncate title={board.name}>{board.name}</Text>}
              rightSection={board.is_default && <Star size={iconSize.inline} weight="fill" className="default-dashboard-star" role="img" aria-label="Default" />}
              onClick={followLink(() => onSelectDashboard(board.id))} />)}
            {boards.length > shownBoards.length && <ViewAll href="/dashboards" name="dashboards" onNavigate={onNavigate} />}
          </RailSection>
        </Stack>
      </ScrollArea>}
    <Stack ref={footer} gap={0} style={{ flexShrink: 0 }}>{pageRow(settingsPage)}</Stack>
  </Stack>;
}

function ViewAll({ href, name, active, onNavigate }: { href: "/dashboards" | "/chat/history"; name: string; active?: boolean; onNavigate(path: PagePath): void }) {
  return <NavItem href={href} className="shell-nav-item" active={active} label="View all" aria-label={`View all ${name}`}
    leftSection={<ArrowRight size={iconSize.navigation} />} onClick={followLink(() => onNavigate(href))} />;
}

function RailEmpty({ children }: { children: string }) {
  // Canon @labstack/ui 2026.12.10 replaces this line with compact DataState.
  return <Text size="sm" c="dimmed" className="rail-empty">{children}</Text>;
}

function RailSection({ title, storageKey, onOpen, children }: { title: string; storageKey: string; onOpen(): void; children: ReactNode }) {
  const id = useId();
  const key = `pitot.rail.${storageKey}`;
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(key) !== "closed"; } catch { return true; }
  });
  const toggle = () => {
    setOpen(!open);
    try { localStorage.setItem(key, open ? "closed" : "open"); } catch { /* Storage can be disabled. */ }
    if (!open) onOpen();
  };
  return <Box component="section" aria-labelledby={`${id}-label`}>
    <UnstyledButton id={`${id}-label`} className="rail-section-label" w="100%" px="sm" py={4}
      aria-expanded={open} aria-controls={id} onClick={toggle}>
      <Text span size="xs" c="dimmed" fw={500}>{title}</Text>
      {open ? <CaretDown size={12} /> : <CaretRight size={12} />}
    </UnstyledButton>
    <div id={id} hidden={!open}>{children}</div>
  </Box>;
}
