import { ActionIcon, Button, Group, Menu, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { ArrowClockwise, CaretDown, Clock, ClockCounterClockwise, Copy, DotsThree, MagnifyingGlassMinus, PencilSimple } from "@phosphor-icons/react";
import { iconSize } from "../icons";
import { useMediaQuery } from "@mantine/hooks";
import { createPortal } from "react-dom";
import { cloneElement, useEffect, useState, type ReactNode } from "react";
import type { DashboardTime } from "../../../panels/types";
import { Timestamp, type TimestampDescription } from "../timestamp";
import { ranges, refreshes } from "./search";

const rangeLabel: Record<string, string> = { "5m": "Last 5 minutes", "15m": "Last 15 minutes", "1h": "Last hour", "3h": "Last 3 hours", "6h": "Last 6 hours", "12h": "Last 12 hours", "24h": "Last 24 hours", "2d": "Last 2 days", "7d": "Last 7 days", "30d": "Last 30 days" };

function timeLabel(time: DashboardTime): string {
  return rangeLabel[time.range ?? "1h"] ?? time.range ?? "Last hour";
}

/** The relative and absolute time picker shared by dashboards and Explore.
 * A page's own picker moves into the shell header; one inside a dialog (the
 * panel editor) stays inline so it remains inside the dialog's focus trap. */
export function RangeMenu({ time, onRange, onAbsolute, inHeader = false }: { time: DashboardTime; onRange(range: string): void; onAbsolute(from: string, to: string): void; inHeader?: boolean }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [opened, setOpened] = useState(false);
  const [host, setHost] = useState<HTMLElement | null>(null);
  // A phone header has no room for it, so there it stays in the page.
  // Read synchronously so a phone never portals into the hidden header slot for a frame.
  const phone = useMediaQuery("(max-width: 48em)", undefined, { getInitialValueInEffect: false });
  const portal = inHeader && !phone;
  useEffect(() => { setHost(portal ? document.getElementById("shell-time-range") : null); }, [portal]);
  const trigger = (text: string, description?: TimestampDescription) => <Menu.Target>
    <Button variant="default" size="sm" w="fit-content" maw={300} leftSection={<Clock />} rightSection={<CaretDown />} {...description}><Text span inherit fw={400} truncate>{text}</Text></Button>
  </Menu.Target>;
  const menu = <Menu position="bottom-end" withinPortal opened={opened} onChange={setOpened}>
    {time.from && time.to ? <Timestamp value={time.from} end={time.to} precision="minute" renderTarget={trigger} /> : trigger(timeLabel(time))}
    <Menu.Dropdown miw={260}>
      <Menu.Label>Relative</Menu.Label>
      {ranges.map((range) => <Menu.Item key={range} onClick={() => onRange(range)} fw={time.range === range ? 600 : undefined}>{rangeLabel[range]}</Menu.Item>)}
      <Menu.Divider />
      <Menu.Label>Absolute (your time zone)</Menu.Label>
      <Group gap={6} px="xs" pb="xs" wrap="nowrap">
        <TextInput type="datetime-local" size="sm" aria-label="From" value={from} onChange={(e) => setFrom(e.currentTarget.value)} />
        <TextInput type="datetime-local" size="sm" aria-label="To" value={to} onChange={(e) => setTo(e.currentTarget.value)} />
      </Group>
      <Group px="xs" pb="xs" justify="flex-end">
        <Button size="sm" disabled={!from || !to || from >= to} onClick={() => { onAbsolute(new Date(from).toISOString(), new Date(to).toISOString()); setOpened(false); }}>Apply range</Button>
      </Group>
    </Menu.Dropdown>
  </Menu>;
  return host ? createPortal(menu, host) : menu;
}

export function Toolbar({ time, refresh, compare, editing, fetching, updatedAt, onRange, onAbsolute, onZoomOut, onRefresh, onRefreshNow, onCompare, onEdit, onHistory, onDuplicate, selecting = false, hasPanels = true, variables, editActions }: {
  time: DashboardTime; refresh: string; compare: boolean; editing: boolean; fetching: boolean; updatedAt: number | null;
  onRange(range: string): void; onAbsolute(from: string, to: string): void; onZoomOut(): void; onRefresh(refresh: string): void; onRefreshNow(): void; onCompare(on: boolean): void; onEdit(): void; onHistory(): void;
  onDuplicate?(): void;
  selecting?: boolean;
  hasPanels?: boolean;
  variables?: ReactNode;
  editActions?: ReactNode;
}) {
  const refreshButton = <Button variant="default" size="sm" px={10} classNames={{ label: "dashboard-toolbar-icon-label" }} aria-label="Refresh now" loading={fetching} onClick={onRefreshNow}><ArrowClockwise size={iconSize.action} /></Button>;
  return <Group gap="xs" wrap="wrap" role="group" aria-label="Dashboard controls">
    {hasPanels && <>
    <RangeMenu inHeader time={time} onRange={onRange} onAbsolute={onAbsolute} />
    <Tooltip label="Zoom out"><Button variant="default" size="sm" px={10} classNames={{ label: "dashboard-toolbar-icon-label" }} aria-label="Zoom out" onClick={onZoomOut}><MagnifyingGlassMinus size={iconSize.action} /></Button></Tooltip>
    <Button.Group data-refresh-controls>
      {updatedAt ? <Timestamp value={updatedAt} renderTarget={(_, exact) => cloneElement(refreshButton, exact)} /> : <Tooltip label="Refresh now">{refreshButton}</Tooltip>}
      <Menu position="bottom-end" withinPortal>
        <Menu.Target>
          <Button variant="default" size="sm" px={8} rightSection={<CaretDown />} aria-label={`Auto refresh: ${refresh}`}>{refresh === "off" ? "Off" : refresh}</Button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>Auto refresh</Menu.Label>
          {refreshes.map(value => <Menu.Item key={value} fw={value === refresh ? 600 : undefined} onClick={() => onRefresh(value)}>{value === "off" ? "Off" : `Every ${value}`}</Menu.Item>)}
        </Menu.Dropdown>
      </Menu>
    </Button.Group>
    <Switch visibleFrom="sm" size="sm" label="Compare with previous period" checked={compare} onChange={(e) => onCompare(e.currentTarget.checked)} />
    {!editing && <Button visibleFrom="sm" variant="default" size="sm" leftSection={<PencilSimple />} onClick={onEdit}>Edit layout</Button>}
    </>}
    <Button visibleFrom="sm" variant="default" size="sm" leftSection={<ClockCounterClockwise />} onClick={onHistory}>History</Button>
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <ActionIcon hiddenFrom="sm" variant="default" size="input-sm" aria-label="More dashboard controls"><DotsThree size={iconSize.action} /></ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        {hasPanels && <>
        <Menu.CheckboxItem checked={compare} onChange={onCompare} closeMenuOnClick>Compare with previous period</Menu.CheckboxItem>
        {!editing && <Menu.Item leftSection={<PencilSimple />} onClick={onEdit}>Edit layout</Menu.Item>}
        </>}
        <Menu.Item leftSection={<ClockCounterClockwise />} onClick={onHistory}>History</Menu.Item>
        {onDuplicate && <Menu.Item leftSection={<Copy />} onClick={onDuplicate}>Duplicate dashboard</Menu.Item>}
      </Menu.Dropdown>
    </Menu>
    {hasPanels && variables}
    {selecting && <Text data-range-paused size="sm" c="dimmed" role="status">Paused while selecting</Text>}
    {hasPanels && editActions && <Group gap="xs" ml="auto" wrap="nowrap">{editActions}</Group>}
  </Group>;
}
