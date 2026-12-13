import { act } from "react";
import { waitFor } from "@testing-library/dom";

export async function choosePanelView(card: ParentNode, mode: "Chart" | "Data" | "Spec") {
  const menu = card.querySelector<HTMLButtonElement>('button[aria-label$=" menu"], button[aria-label$=" menu, refresh failed"]');
  if (!menu) throw new Error("Panel menu is unavailable");
  await act(async () => menu.click());
  const selector = `[role="menuitem"][data-panel-view="${mode}"]`;
  const item = await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    if (!button) throw new Error(`Panel menu is missing ${mode}`);
    return button;
  });
  await act(async () => item.click());
}
