import { Bell, Compass, Gear, ListMagnifyingGlass, Path, SquaresFour } from "@phosphor-icons/react";
import type { MouseEvent } from "react";

export const primaryPages = [
  { path: "/explore", label: "Explore", Icon: Compass },
  { path: "/logs", label: "Logs", Icon: ListMagnifyingGlass },
  { path: "/traces", label: "Traces", Icon: Path },
  { path: "/dashboards", label: "Dashboards", Icon: SquaresFour },
  { path: "/alerts", label: "Alerts", Icon: Bell },
] as const;
export const settingsPage = { path: "/settings", label: "Settings", Icon: Gear } as const;

export type PagePath = typeof primaryPages[number]["path"] | typeof settingsPage.path | "/chat/history";

export function followLink(navigate: () => void) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate();
  };
}
