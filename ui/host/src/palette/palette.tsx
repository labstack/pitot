import "@mantine/spotlight/styles.css";
import { Group, Kbd, Text, Title } from "@mantine/core";
import { createSpotlight, Spotlight, useSpotlight } from "@mantine/spotlight";
import { ChatCircle, MagnifyingGlass, Path, Plus, Sparkle, SquaresFour } from "@phosphor-icons/react";
import { useDebouncedValue } from "@mantine/hooks";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId, useState, type ReactNode } from "react";
import { useChatHistory } from "../chat-history";
import { dashboardsKey, dashboardsStaleTime, listDashboards } from "../dashboards/api";
import { iconSize } from "../icons";
import { primaryPages, settingsPage } from "../navigation";
import { serviceSearch, traceSearch, usePaletteServices } from "./sources";

const [store, controls] = createSpotlight();
export const openPalette = controls.open;

type Result = { id: string; label: string; icon: ReactNode; select(): void };

export function CommandPalette({ agentAvailable, onNewChat, onCreateWithAI, onNewDashboard }: {
  agentAvailable: boolean; onNewChat(): void; onCreateWithAI(): void; onNewDashboard(): void;
}) {
  const navigate = useNavigate();
  const { opened, selected, listId } = useSpotlight(store);
  const optionPrefix = useId();
  const [query, setQuery] = useState("");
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
    { label: "Services", results: services.items.map(({ namespace, service }) => ({
      id: JSON.stringify([namespace, service]), label: `${namespace}/${service}`, icon: <Path />,
      select: () => void navigate({ to: "/traces", search: serviceSearch(namespace, service) }),
    })) },
    { label: "Dashboards", results: (dashboards.data ?? []).map(board => ({
      id: board.id, label: board.name, icon: <SquaresFour />,
      select: () => void navigate({ to: "/dashboards/$dashboardId", params: { dashboardId: board.id }, search: {} }),
    })) },
    { label: "Chats", results: agentAvailable ? (chats.data?.pages[0]?.items ?? []).map(chat => ({
      id: chat.id, label: chat.title || "Untitled chat", icon: <ChatCircle />,
      select: () => void navigate({ to: "/chat/$threadId", params: { threadId: chat.id } }),
    })) : [] },
    { label: "Actions", results: [
      { id: "new-dashboard", label: "New dashboard", icon: <Plus />, select: onNewDashboard },
      ...(agentAvailable ? [
        { id: "new-chat", label: "New chat", icon: <Plus />, select: onNewChat },
        { id: "build-dashboard", label: "Create dashboard with AI", icon: <Sparkle />, select: onCreateWithAI },
      ] : []),
    ] },
  ].map(group => ({ ...group, results: group.results.filter(result => result.label.toLowerCase().includes(needle)) }));

  const traceResult: Result | undefined = traceID ? {
    id: traceID, label: `Open trace ${traceID}`, icon: <Path />,
    select: () => void navigate({ to: "/traces", search: traceSearch(traceID) }),
  } : undefined;
  const options = [...(traceResult ? [traceResult] : []), ...groups.flatMap(group => group.results)];
  const optionIndexes = new Map(options.map((option, index) => [option, index]));
  const optionId = (index: number) => `${optionPrefix}-option-${index}`;
  const renderOption = (result: Result) => {
    const index = optionIndexes.get(result)!;
    // Spotlight strips the DOM id from an Action's props in Mantine 9.9.1.
    return <Spotlight.Action key={result.id} role="option" aria-selected={index === selected} data-selected={index === selected || undefined}
      ref={node => { if (node) node.id = optionId(index); }}
      label={result.label} leftSection={result.icon} onClick={result.select} />;
  };
  const hasResults = options.length > 0;
  const pending = services.pending || dashboards.isPending || (agentAvailable && (chatQuery !== needle || chats.isPending));
  const partial = services.error || dashboards.isError || (agentAvailable && chats.isError);
  return <Spotlight.Root store={store} title={<Title order={2} size="h3">Search or jump to</Title>} query={query} onQueryChange={setQuery}
    shortcut={["ctrl + K", "meta + K"]} tagsToIgnore={[]} triggerOnContentEditable
    scrollable
    classNames={{ header: "palette-header", search: "palette-search", actionsList: "palette-actions", action: "palette-action", actionsGroup: "palette-group", footer: "palette-footer" }}>
    <Spotlight.Search data-autofocus type="search" role="combobox" aria-expanded={opened} aria-controls={listId || undefined}
      aria-activedescendant={options[selected] ? optionId(selected) : undefined} aria-autocomplete="list"
      aria-label="Search pages, services, dashboards and chats" placeholder="Search or jump to…" leftSection={<MagnifyingGlass size={iconSize.action} />}
      onKeyDownCapture={event => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing || !options[0] || options[selected]) return;
        event.preventDefault();
        event.stopPropagation();
        document.getElementById(optionId(0))?.click();
      }} />
    <Spotlight.ActionsList role="listbox" aria-label="Search results">
      {traceResult && renderOption(traceResult)}
      {groups.map(({ label, results }) => results.length > 0 && <Spotlight.ActionsGroup key={label} role="group" aria-label={`${label}, ${results.length} ${results.length === 1 ? "result" : "results"}`} label={`${label} · ${results.length}`}>
        {results.map(renderOption)}
      </Spotlight.ActionsGroup>)}
    </Spotlight.ActionsList>
    {/* Canon @labstack/ui 2026.12.10 replaces this line with compact DataState. */}
    {!hasResults && <Spotlight.Empty role="status">{pending ? "Searching…" : partial ? "Some results could not be loaded." : "No results found."}</Spotlight.Empty>}
    <Spotlight.Footer>
      <Group gap="sm" px="sm" py="xs" wrap="wrap">
        <Text size="xs" c="dimmed"><Kbd size="xs">↑↓</Kbd> Navigate</Text>
        <Text size="xs" c="dimmed"><Kbd size="xs">↵</Kbd> Open</Text>
        <Text size="xs" c="dimmed"><Kbd size="xs">Esc</Kbd> Close</Text>
        {partial && hasResults && <Text size="xs" c="dimmed">Some results could not be loaded.</Text>}
      </Group>
    </Spotlight.Footer>
  </Spotlight.Root>;
}
