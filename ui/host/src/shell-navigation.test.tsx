import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { within } from "@testing-library/dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}), useRouterState: () => "/dashboards" }));
vi.mock("./app-context", () => ({ createDashboardPrompt: "", usePitotApp: () => ({ agentAvailable: false, threadID: "", threadMissing: false, newThread: vi.fn(), selectThread: vi.fn(), openChat: vi.fn() }) }));
vi.mock("./auth", () => ({ logout: vi.fn(), authorizedFetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init), useViewer: () => ({ id: "u", email: "u@example.test", display_name: "U", status: "active", role: "admin" }) }));
import Shell from "./shell";

const cleanups: (() => void)[] = [];
const burgerButton = () => document.querySelector<HTMLButtonElement>(".mantine-Burger-root")!;
let mobile = false;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ dashboards: [], signals: {} })));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: mobile && query.includes("width < 62em"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
});
afterEach(async () => { await act(async () => cleanups.splice(0).forEach(cleanup => cleanup())); vi.unstubAllGlobals(); document.body.innerHTML = ""; mobile = false; });

async function render() {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><MantineProvider><Shell><p>Page</p></Shell></MantineProvider></QueryClientProvider>));
  cleanups.push(() => { root.unmount(); client.clear(); });
  const ui = within(document.body);
  const wait = async (assertion: () => void) => vi.waitFor(async () => { await act(async () => {}); assertion(); }, { timeout: 3000, interval: 10 });
  return { ui, wait };
}

describe("Shell navigation", () => {
  it("opens one named command palette from the header", async () => {
    const { ui, wait } = await render();
    const search = ui.getAllByRole("button", { name: /^Search/ })[0]!;
    search.focus();
    await act(async () => search.click());
    await wait(() => expect(ui.getByRole("dialog", { name: "Search or jump to" })).toBeTruthy());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })));
    await wait(() => expect(ui.queryByRole("dialog", { name: "Search or jump to" })).toBeNull());
  });

  it("collapses and expands the desktop navigation", async () => {
    const { ui } = await render();
    const collapse = ui.getByRole("button", { name: "Collapse navigation" });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    await act(async () => collapse.click());
    expect(ui.getByRole("button", { name: "Expand navigation" }).getAttribute("aria-expanded")).toBe("false");
    await act(async () => ui.getByRole("button", { name: "Expand navigation" }).click());
    expect(ui.getByRole("button", { name: "Collapse navigation" })).toBeTruthy();
  });

  it("offers a skip link to the page and says whether the navigation is open", async () => {
    const { ui, wait } = await render();
    const skip = ui.getByRole("link", { name: "Skip to content" });
    expect(document.querySelector(skip.getAttribute("href")!)?.textContent).toBe("Page");
    const burger = burgerButton();
    expect(burger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => burger.click());
    await wait(() => expect(burgerButton().getAttribute("aria-expanded")).toBe("true"));
    expect(burgerButton().getAttribute("aria-label")).toBe("Close navigation");
  });

  it("returns focus to the mobile navigation toggle when the drawer closes", async () => {
    mobile = true;
    const { ui, wait } = await render();
    const burger = burgerButton();
    expect(burger.hasAttribute("aria-controls")).toBe(false);
    burger.focus();
    await act(async () => burger.click());
    await wait(() => {
      const dialog = ui.getByRole("dialog");
      const controls = burger.getAttribute("aria-controls");
      expect(controls).toBeTruthy();
      expect(dialog.contains(document.getElementById(controls!))).toBe(true);
    });
    await act(async () => ui.getByRole("dialog").querySelector<HTMLButtonElement>(".mantine-Drawer-close")!.click());
    await wait(() => expect(document.activeElement).toBe(burger));
    expect(burger.getAttribute("aria-expanded")).toBe("false");
    expect(burger.hasAttribute("aria-controls")).toBe(false);
  });
});
