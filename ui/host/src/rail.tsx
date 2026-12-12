import { DataState, NavItem } from "@labstack/ui";
import { Box, ScrollArea, Stack, Text, UnstyledButton } from "@mantine/core";
import { ArrowRight, CaretDown, CaretRight, ChatCircle, Plus, SquaresFour, Star } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import { ChatRows, useChatHistory } from "./chat-history";
import { dashboardsKey, dashboardsStaleTime, listDashboards } from "./dashboards/api";
import { iconSize } from "./icons";
import { followLink, primaryPages, settingsPage, type PagePath } from "./navigation";

export type RailProps = {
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

export default function Rail({ collapsed = false, agentAvailable, activeThreadID, activeDashboardID, activePath, onNewChat, onSelectThread, onDeletedThread, onSelectDashboard, onNavigate }: RailProps) {
  const history = useChatHistory(agentAvailable && !collapsed);
  const dashboards = useQuery({ queryKey: dashboardsKey, queryFn: listDashboards, refetchInterval: 30_000, staleTime: dashboardsStaleTime, enabled: !collapsed });
  const threads = history.data?.pages[0]?.items ?? [];
  const recentThreads = threads.slice(0, recentLimit);
  const selectedThread = threads.find(thread => thread.id === activeThreadID);
  if (selectedThread && !recentThreads.includes(selectedThread)) recentThreads.push(selectedThread);
  const boards = dashboards.data ?? [];
  const recentBoards = boards.filter(board => !board.is_default).slice(0, recentLimit);
  const shownBoards = boards.filter(board => board.is_default || recentBoards.includes(board) || board.id === activeDashboardID);

  const label = (value: string) => collapsed ? undefined : value;
  const pageRow = ({ path, label: name, Icon }: typeof primaryPages[number] | typeof settingsPage) => <NavItem
    key={path} href={path} className="shell-nav-item" title={collapsed ? name : undefined} aria-label={collapsed ? name : undefined}
    active={activePath === path || (path !== "/dashboards" && activePath?.startsWith(`${path}/`))}
    leftSection={<Icon size={iconSize.navigation} />} label={label(name)} onClick={followLink(() => onNavigate(path))} />;

  return <Stack gap="sm" h="100%" mih={0} component="nav" aria-label="Navigation" data-rail-collapsed={collapsed || undefined}>
    <Stack gap={0}>
      {agentAvailable && <NavItem component="button" type="button" className="shell-nav-item" aria-label={collapsed ? "New chat" : undefined}
        title={collapsed ? "New chat" : undefined} leftSection={<Plus size={iconSize.navigation} />} label={label("New chat")} onClick={onNewChat} />}
      {primaryPages.map(pageRow)}
      {collapsed && agentAvailable && <NavItem href="/chat/history" className="shell-nav-item" title="Chats" aria-label="Chats"
        active={activePath === "/chat/history"} leftSection={<ChatCircle size={iconSize.navigation} />} onClick={followLink(() => onNavigate("/chat/history"))} />}
    </Stack>
    {collapsed ? <Box flex={1} /> :
      // Canon @labstack/ui 2026.12.10 supplies the hover-only, overlay rail scrollbar.
      <ScrollArea type="hover" scrollbarSize={6} scrollbars="y" flex={1} mih={0}>
        <Stack gap="sm">
          {agentAvailable && <RailSection title="Recent" storageKey="chats">
            {history.isPending && <DataState state="loading" loadingLabel="Loading chats" rows={0} />}
            {history.isError && <NavItem component="button" className="shell-nav-item" label="Retry loading chats" onClick={() => void history.refetch()} />}
            {history.isSuccess && threads.length === 0 && <RailEmpty>No chats yet.</RailEmpty>}
            <ChatRows threads={recentThreads} activeID={activeThreadID} onSelect={onSelectThread} onDeleted={onDeletedThread} />
            <ViewAll href="/chat/history" name="chats" active={activePath === "/chat/history"} onNavigate={onNavigate} />
          </RailSection>}
          <RailSection title="Saved dashboards" storageKey="dashboards">
            {dashboards.isPending && <DataState state="loading" loadingLabel="Loading dashboards" rows={0} />}
            {dashboards.isError && <NavItem component="button" className="shell-nav-item" label="Retry loading dashboards" onClick={() => void dashboards.refetch()} />}
            {dashboards.isSuccess && boards.length === 0 && <RailEmpty>No dashboards yet.</RailEmpty>}
            {shownBoards.map(board => <NavItem key={board.id} href={`/dashboards/${encodeURIComponent(board.id)}`} className="shell-nav-item"
              active={board.id === activeDashboardID} leftSection={<SquaresFour size={iconSize.navigation} />}
              label={<Text span inherit display="block" truncate title={board.name}>{board.name}</Text>}
              rightSection={board.is_default && <Star size={iconSize.inline} weight="fill" role="img" aria-label="Default" />}
              onClick={followLink(() => onSelectDashboard(board.id))} />)}
            <ViewAll href="/dashboards" name="dashboards" onNavigate={onNavigate} />
          </RailSection>
        </Stack>
      </ScrollArea>}
    <Stack gap={0}>{pageRow(settingsPage)}</Stack>
  </Stack>;
}

function ViewAll({ href, name, active, onNavigate }: { href: "/dashboards" | "/chat/history"; name: string; active?: boolean; onNavigate(path: PagePath): void }) {
  return <NavItem href={href} className="shell-nav-item" active={active} label="View all" aria-label={`View all ${name}`}
    leftSection={<ArrowRight size={iconSize.navigation} />} onClick={followLink(() => onNavigate(href))} />;
}

function RailEmpty({ children }: { children: string }) {
  // Canon @labstack/ui 2026.12.10 replaces this line with compact DataState.
  return <Text size="sm" c="dimmed" px="sm">{children}</Text>;
}

function RailSection({ title, storageKey, children }: { title: string; storageKey: string; children: ReactNode }) {
  const id = useId();
  const key = `pitot.rail.${storageKey}`;
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(key) !== "closed"; } catch { return true; }
  });
  const toggle = () => {
    setOpen(!open);
    try { localStorage.setItem(key, open ? "closed" : "open"); } catch { /* Storage can be disabled. */ }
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
