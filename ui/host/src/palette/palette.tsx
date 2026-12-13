import "@mantine/spotlight/styles.css";
import { Group, Kbd, Text, VisuallyHidden } from "@mantine/core";
import { createSpotlight, Spotlight, useSpotlight } from "@mantine/spotlight";
import { ArrowRight, ChatCircle, MagnifyingGlass, Path, Plus, Sparkle, SquaresFour } from "@phosphor-icons/react";
import { useDebouncedValue } from "@mantine/hooks";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import { useChatHistory } from "../chat-history";
import { dashboardsKey, dashboardsStaleTime, listDashboards } from "../dashboards/api";
import { iconSize } from "../icons";
import { primaryPages, settingsPage } from "../navigation";
import { serviceSearch, traceSearch, usePaletteServices } from "./sources";

const [store, paletteControls] = createSpotlight();
export { paletteControls };

type Result = { id: string; label: string; icon: ReactNode; select(): void; keywords?: string; updatedAt?: string; keepOpen?: boolean };
type Option = Result & { key: string };

const previewLimit = 5;

function matchRank(result: Result, needle: string) {
  const fields = [result.label.toLowerCase(), result.keywords?.toLowerCase() ?? ""];
  if (fields.some(field => field.startsWith(needle))) return 0;
  return fields.some(field => field.includes(needle)) ? 1 : 2;
}

export function CommandPalette({ agentAvailable, onNewChat, onCreateWithAI, onNewDashboard }: {
  agentAvailable: boolean; onNewChat(): void; onCreateWithAI(): void; onNewDashboard(): void;
}) {
  const navigate = useNavigate();
  const { opened } = useSpotlight(store);
  const optionPrefix = useId();
  const listId = `${optionPrefix.replaceAll(":", "")}-results`;
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const needle = query.trim().toLowerCase();
  const [chatQuery] = useDebouncedValue(needle, 200);
  const dashboards = useQuery({ queryKey: dashboardsKey, queryFn: listDashboards, enabled: opened, staleTime: dashboardsStaleTime });
  const chats = useChatHistory(opened && agentAvailable, chatQuery);
  const services = usePaletteServices(opened);
  const traceID = /^[0-9a-f]{32}$/.test(needle) ? needle : undefined;
  const pages = [...primaryPages, settingsPage];
  const groups: { label: string; results: Result[] }[] = [
    { label: "Pages", results: pages.map(({ path, label, Icon }) => ({
      id: path, label, icon: <Icon />, select: () => void navigate({ to: path }),
    })) },
    { label: "Dashboards", results: (dashboards.data ?? []).map(board => ({
      id: board.id, label: board.name, icon: <SquaresFour />, updatedAt: board.updated_at,
      select: () => void navigate({ to: "/dashboards/$dashboardId", params: { dashboardId: board.id }, search: {} }),
    })) },
    { label: "Services", results: services.items.map(({ namespace, service }) => ({
      id: JSON.stringify([namespace, service]), label: `${namespace}/${service}`, keywords: service, icon: <Path />,
      select: () => void navigate({ to: "/traces", search: serviceSearch(namespace, service) }),
    })) },
    { label: "Chats", results: agentAvailable ? (chats.data?.pages.flatMap(page => page.items) ?? []).map(chat => ({
      id: chat.id, label: chat.title || "Untitled chat", icon: <ChatCircle />, updatedAt: chat.updated_at,
      select: () => void navigate({ to: "/chat/$threadId", params: { threadId: chat.id } }),
    })) : [] },
    { label: "Actions", results: [
      { id: "new-dashboard", label: "New dashboard", icon: <Plus />, select: onNewDashboard },
      ...(agentAvailable ? [
        { id: "new-chat", label: "New chat", icon: <Plus />, select: onNewChat },
        { id: "build-dashboard", label: "Create dashboard with AI", icon: <Sparkle />, select: onCreateWithAI },
      ] : []),
    ] },
  ];
  const previews = groups.map(({ label, results }) => {
    // Chat search can match a thread’s original title even after a rename.
    const serverMatches = label === "Chats" && chatQuery === needle;
    const ranked = results.map(result => ({ result, rank: matchRank(result, needle) }))
      .filter(match => serverMatches || match.rank < 2)
      .sort((a, b) => a.rank - b.rank || (b.result.updatedAt ?? "").localeCompare(a.result.updatedAt ?? ""))
      .map(match => match.result);
    const limited = ranked.length > previewLimit + 1 && expanded !== label;
    const visible = ranked.slice(0, limited ? previewLimit : undefined);
    if (limited) {
      visible.push({ id: `${label}-all`, label: `Show all ${ranked.length}`, icon: <ArrowRight />, keepOpen: true, select: () => setExpanded(label) });
    } else if (label === "Chats" && chats.hasNextPage) {
      visible.push({ id: "more-chats", label: chats.isFetchingNextPage ? "Loading more chats…" : "Load more chats", icon: <ArrowRight />, keepOpen: true, select: () => void chats.fetchNextPage() });
    }
    return { label, count: ranked.length, visible: visible.map(result => ({ ...result, key: JSON.stringify([label, result.id]) })) };
  });

  const traceResult: Option | undefined = traceID ? {
    id: traceID, key: JSON.stringify(["Trace", traceID]), label: `Open trace ${traceID}`, icon: <Path />,
    select: () => void navigate({ to: "/traces", search: traceSearch(traceID) }),
  } : undefined;
  const options = [...(traceResult ? [traceResult] : []), ...previews.flatMap(group => group.visible)];
  const optionId = (key: string) => `${optionPrefix}-option-${encodeURIComponent(key)}`;
  const activeIndex = Math.max(0, options.findIndex(option => option.key === selectedKey));
  const active = options[activeIndex];
  const activeKey = opened ? active?.key : undefined;
  const activeId = activeKey ? optionId(activeKey) : undefined;
  useLayoutEffect(() => {
    if (selectedKey !== activeKey) setSelectedKey(activeKey);
  }, [activeKey, selectedKey]);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, activeIndex, query]);
  const renderOption = (result: Option) => {
    const selected = result.key === activeKey;
    // Spotlight strips the DOM id from an Action's props in Mantine 9.9.1.
    // Exclude these rows from Spotlight's index-based navigation and query resets.
    return <Spotlight.Action key={result.key} role="option" aria-selected={selected} data-action={undefined}
      ref={node => { if (node) node.id = optionId(result.key); }}
      label={result.label} leftSection={result.icon} closeSpotlightOnTrigger={!result.keepOpen} onClick={result.select} />;
  };
  const hasResults = options.length > 0;
  const pending = services.pending || dashboards.isPending || (agentAvailable && (chatQuery !== needle || chats.isPending));
  const partial = services.error || dashboards.isError || (agentAvailable && chats.isError);
  return <Spotlight.Root store={store} title={<VisuallyHidden>Search or jump to</VisuallyHidden>} centered={false} yOffset="12dvh" transitionProps={{ transition: "fade", duration: 120 }} query={query}
    onQueryChange={value => {
      setQuery(value);
      setExpanded(undefined);
      setSelectedKey(undefined);
    }}
    shortcut={["ctrl + K", "meta + K"]} tagsToIgnore={[]} triggerOnContentEditable
    scrollable
    classNames={{ content: "palette-dialog", header: "palette-title", actionsList: "palette-actions", action: "palette-action", actionsGroup: "palette-group", footer: "palette-footer" }}>
    <Spotlight.Search classNames={{ input: "palette-search-input" }} data-autofocus type="search" role="combobox" aria-expanded={opened} aria-controls={listId}
      aria-activedescendant={activeId} aria-autocomplete="list"
      aria-label="Search pages, services, dashboards and chats" placeholder="Search or jump to…" leftSection={<MagnifyingGlass size={iconSize.action} />}
      onKeyDownCapture={event => {
        if (event.nativeEvent.isComposing || !active || !["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") {
          document.getElementById(optionId(active.key))?.click();
          return;
        }
        const direction = event.key === "ArrowDown" ? 1 : -1;
        const next = options[(activeIndex + direction + options.length) % options.length];
        setSelectedKey(next.key);
      }} />
    <Spotlight.ActionsList id={listId} role="listbox" aria-label="Search results">
      {traceResult && renderOption(traceResult)}
      {previews.map(({ label, count, visible }) => visible.length > 0 && <Spotlight.ActionsGroup key={label} role="group" aria-label={`${label}, ${count} ${count === 1 ? "result" : "results"}`} label={`${label} · ${count}`}>
        {visible.map(renderOption)}
      </Spotlight.ActionsGroup>)}
    </Spotlight.ActionsList>
    {/* Canon @labstack/ui 2026.12.10 replaces this line with compact DataState. */}
    {!hasResults && <Spotlight.Empty role="status">{pending ? "Searching…" : partial ? "Some results could not be loaded." : "No results found."}</Spotlight.Empty>}
    {partial && hasResults && <Text size="xs" c="dimmed" px="md" py="xs" role="status">Some results could not be loaded.</Text>}
    <Spotlight.Footer visibleFrom="sm">
      <Group gap="sm" px="sm" py="xs" wrap="wrap">
        <Text size="xs" c="dimmed"><Kbd size="xs">↑↓</Kbd> Navigate</Text>
        <Text size="xs" c="dimmed"><Kbd size="xs">↵</Kbd> Open</Text>
        <Text size="xs" c="dimmed"><Kbd size="xs">Esc</Kbd> Close</Text>
      </Group>
    </Spotlight.Footer>
  </Spotlight.Root>;
}
