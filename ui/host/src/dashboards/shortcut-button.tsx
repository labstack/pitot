import { ActionIcon, Tooltip } from "@mantine/core";
import { Keyboard } from "@phosphor-icons/react";
import { iconSize } from "../icons";
export function ShortcutButton({onClick}: {onClick(): void}) {
  return <Tooltip label="Keyboard shortcuts (?)"><ActionIcon variant="subtle" color="gray" aria-label="Keyboard shortcuts (?)" onClick={onClick}><Keyboard size={iconSize.action}/></ActionIcon></Tooltip>;
}
